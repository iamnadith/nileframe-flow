"""Finite Nileframe Flow runner. Media bytes go directly to panel storage.

The control API owns durable state; this directory is only a local cache.
No source-site credentials, signed URLs or access tokens are logged.
"""
from __future__ import annotations
import base64
import codecs
from contextvars import ContextVar
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import hashlib
import http.client
import ipaddress
import socket
import json
import mimetypes
import os
from pathlib import Path
import shutil
import re
from datetime import datetime, timezone, timedelta
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import unicodedata

STAGES = ['queued', 'downloading', 'downloaded', 'uploading', 'uploaded', 'registering', 'registered', 'processing', 'completed']
METADATA_PROVIDERS = frozenset({'avchecker','r18dev','libredmm','javtrailers','javlibrary','javdb','javbus','javguru','javdatabase','javmost','jav321','avdanyu','fc2','10musume','pacopacomama'})
_libredmm_request_lock=threading.Lock()
_libredmm_last_request=None
_metadata_deadline=ContextVar('flow_metadata_deadline',default=None)

def source_url_reference_code(value):
    try:
        parts = urllib.parse.urlsplit(str(value))
        if not re.fullmatch(r'(?:www\.)?(?:missav\.(?:ai|ws|live)|missav123\.com)', parts.hostname or ''):
            return ''
        match = re.fullmatch(r'/(?:dm\d+/)?(?:(?:en|ja|zh|cn|tw)/)?([^/]+)/?', parts.path)
        leaf = unicodedata.normalize('NFKC', urllib.parse.unquote(match.group(1))).upper() if match else ''
        leaf=leaf.replace('_','-').removesuffix('-UNCENSORED-LEAK')
        if not re.fullmatch(r'(?:C-\d{4}|(?:MUSUME-\d{6}-\d{2}|PACOPACOMAMA-\d{6}-\d{3})|FC2-(?:PPV-)?\d{5,10}|[A-Z]{2,12}-?\d{2,8})', leaf): return ''
        return infer_reference_code(leaf)
    except ValueError:
        return ''


def infer_reference_code(*values):
    routed = {code for value in values if re.match(r'https?://', str(value or ''), re.I) for code in [source_url_reference_code(value)] if code}
    if routed: return next(iter(routed)) if len(routed) == 1 else ''

    ordered = sorted(values, key=lambda value: bool(re.match(r'https?://', str(value or ''), re.I)))
    for value in ordered:
        value = str(value or '')
        if re.match(r'https?://', value, re.I):
            value = urllib.parse.urlsplit(value).path
        text = re.sub('[\u2010\u2011\u2013\u2014_]', '-', unicodedata.normalize('NFKC', urllib.parse.unquote(value)).upper())
        special=r'(?:^|[^A-Z0-9])((?:MUSUME-\d{6}-\d{2}|PACOPACOMAMA-\d{6}-\d{3})|C-\d{4})(?![A-Z0-9]|-\d)'
        codes=set(re.findall(special,text))
        text=re.sub(special,' ',text)
        codes.update('FC2-PPV-' + match for match in re.findall(r'(?:^|[^A-Z0-9])FC2[-\s]*(?:PPV[-\s]*)?(\d{5,10})(?![A-Z0-9])', text))
        text = re.sub(r'(?:^|[^A-Z0-9])FC2[-\s]*(?:PPV[-\s]*)?(\d{5,10})(?![A-Z0-9])', ' ', text)
        codes.update({prefix + '-' + number for prefix, number in re.findall(r'(?:^|[^A-Z0-9])([A-Z]{2,12})[-\s]?(\d{2,8})(?![A-Z0-9])', text) if prefix not in {'MUSUME','PACOPACOMAMA','HD','UHD','FHD','EP','VOL','PART','VIDEO','HEVC','AVC','MP'}})
        if codes:
            return next(iter(codes)) if len(codes) == 1 else ''
    return ''



def reference_from_source_record(url, html):
    """Resolve only explicit release identifiers; titles and URL slugs are not proof."""
    from bs4 import BeautifulSoup
    checked_url(url)
    soup = BeautifulSoup(html, 'html.parser')
    route_code = source_url_reference_code(url)
    found = {route_code: ['source-route.missav']} if route_code else {}
    def accept(value, location):
        if not isinstance(value, str):
            return
        normalized = re.sub('[\u2010\u2011\u2013\u2014_]', '-', unicodedata.normalize('NFKC', value)).strip()
        code = infer_reference_code(normalized)
        if code and re.fullmatch(r'(?:C-\d{4}|(?:MUSUME-\d{6}-\d{2}|PACOPACOMAMA-\d{6}-\d{3})|FC2[-\s]*(?:PPV[-\s]*)?\d{5,10}|[A-Z]{2,12}[-\s]?\d{2,8})', normalized, re.I):
            found.setdefault(code, []).append(location)
    for selector in ['[itemprop="sku"]', '[itemprop="productID"]', '[itemprop="identifier"]']:
        for node in soup.select(selector):
            accept(node.get('content') or node.get_text(' ', strip=True), selector)
    for node in soup.select('[data-video-code]'):
        accept(node.get('data-video-code'), 'attribute.data-video-code')
    def structured(value):
        if isinstance(value, list):
            for child in value: structured(child)
        elif isinstance(value, dict):
            kinds = value.get('@type', [])
            if isinstance(kinds, str): kinds = [kinds]
            if any(kind in {'Movie', 'VideoObject', 'Product'} for kind in kinds):
                for key in ['sku', 'productID', 'identifier']:
                    item = value.get(key)
                    if isinstance(item, dict): item = item.get('value')
                    accept(item, 'jsonld.' + key)
            for child in value.values():
                if isinstance(child, (dict, list)): structured(child)
    for node in soup.select('script[type="application/ld+json"]'):
        try: structured(json.loads(node.string or node.get_text()))
        except (ValueError, TypeError): pass
    labels = {'\u54c1\u756a', '\u756a\u53f7', '\u756a\u865f', '\u4f5c\u54c1\u756a\u53f7', 'release code', 'catalog number', 'product id'}
    for node in soup.select('dt, th'):
        label = node.get_text(' ', strip=True).rstrip(':\uff1a').strip().casefold()
        sibling = node.find_next_sibling('dd' if node.name == 'dt' else 'td')
        if label in labels and sibling:
            accept(sibling.get_text(' ', strip=True), 'label.' + label)
    return {'status': 'verified' if len(found) == 1 else 'conflict' if found else 'unavailable',
            'referenceCode': next(iter(found)) if len(found) == 1 else '',
            'sourceUrl': url, 'identifiers': found}


def bounded_text(value, limit):
    # Flow validates JavaScript string lengths in UTF-16 code units.
    return str(value).encode('utf-16-le', errors='ignore')[:limit * 2].decode('utf-16-le', errors='ignore')


def parse_date(value):
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).strip().replace('/', '-').replace('Z', '+00:00'))
        return int(parsed.replace(tzinfo=parsed.tzinfo or timezone.utc).timestamp())
    except ValueError:
        return None

def public_html(url, *, allowed_hosts=None, language=None, as_json=False, timeout=15, form=None):
    deadline=time.monotonic()+timeout
    if _metadata_deadline.get() is not None:deadline=min(deadline,_metadata_deadline.get())
    def remaining():
        seconds=deadline-time.monotonic()
        if seconds<=0:raise TimeoutError('Metadata provider request budget expired')
        return seconds
    checked_url(url)
    def validate(address):
        parts = checked_url(address)
        if allowed_hosts and (parts.hostname not in allowed_hosts or parts.port not in (None, 443)):
            raise ValueError('The metadata provider redirected outside trusted hosts')
    validate(url)
    headers={'User-Agent': 'NileframeFlow/0.1 (metadata and publication-date reader)', 'Accept': 'application/json' if as_json else 'text/html'}
    if language:
        headers['Accept-Language']='en-US,en;q=0.9' if language=='en' else language
    if form is not None:headers['Content-Type']='application/x-www-form-urlencoded'
    request = urllib.request.Request(url, data=urllib.parse.urlencode(form).encode('utf-8') if form is not None else None, headers=headers)
    curl_binary=shutil.which('curl')
    if os.environ.get('FLOW_METADATA_HTTP_CLIENT','curl')=='curl' and curl_binary:
        for _ in range(6):
            validate(url)
            with tempfile.TemporaryDirectory(prefix='flow-public-') as folder:
                body_path=Path(folder)/'body';header_path=Path(folder)/'headers'
                budget=remaining()
                args=[curl_binary,'--silent','--show-error','--proto','=https','--max-time',str(budget),'--connect-timeout',str(min(5,budget)),
                      '--max-filesize','2000000','--output',str(body_path),'--dump-header',str(header_path),'--write-out','%{http_code}']
                for name,value in headers.items():args.extend(['--header',name+': '+value])
                if form is not None:
                    for name,value in form.items():args.extend(['--data-urlencode',str(name)+'='+str(value)])
                if allowed_hosts and any(parts[0] in allowed_hosts for parts in globals().get('_CATALOG',{}).values()):
                    args.extend(['--noproxy','*','--resolve',_public_media_route(url)])
                args.extend(['--url',url])
                try:result=subprocess.run(args,capture_output=True,timeout=budget+1,check=False,creationflags=subprocess.CREATE_NO_WINDOW if os.name=='nt' else 0)
                except subprocess.TimeoutExpired:raise TimeoutError('Metadata provider request budget expired') from None
                if result.returncode==28:raise TimeoutError('Metadata provider request budget expired')
                if result.returncode==63:raise ValueError('Provider response too large')
                if result.returncode:raise OSError('Metadata transport failed')
                status=int(result.stdout.decode('ascii').strip())
                if not header_path.exists() or header_path.stat().st_size>100000:raise ValueError('Invalid provider headers')
                from email import message_from_bytes
                blocks=header_path.read_bytes().replace(b'\r\n',b'\n').split(b'\n\n')
                block=next((value for value in reversed(blocks) if value.startswith(b'HTTP/')),b'')
                response_headers=message_from_bytes(block.split(b'\n',1)[1] if b'\n' in block else b'')
                if status in {301,302,303,307,308}:
                    location=response_headers.get('Location')
                    if not location:raise ValueError('Invalid provider redirect')
                    url=urllib.parse.urljoin(url,location);validate(url)
                    if status in {301,302,303}:form=None
                    continue
                if not 200<=status<300:raise urllib.error.HTTPError(url,status,'Provider request failed',response_headers,None)
                if not body_path.exists() or body_path.stat().st_size>2000000:raise ValueError('Provider response too large')
                data=body_path.read_bytes()
                if as_json:return json.loads(data)
                from bs4 import BeautifulSoup
                soup=BeautifulSoup(data,'html.parser');soup._flow_source_url=url;return soup
        raise ValueError('Too many provider redirects')
    if allowed_hosts:
        class TrustedRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                validate(newurl)
                # urllib passes the previous request timeout into the next
                # open, so redirects consume the same request budget.
                req.timeout=remaining()
                return super().redirect_request(req, fp, code, msg, headers, newurl)
        response = urllib.request.build_opener(TrustedRedirect()).open(request, timeout=remaining())
    else:
        response = urllib.request.urlopen(request, timeout=remaining())
    with response:
        validate(response.geturl())
        data=bytearray()
        while True:
            seconds=remaining()
            # HTTPResponse.read1 returns one buffered/socket chunk rather than
            # waiting to fill a read while a slow peer resets socket timeouts.
            sock=getattr(getattr(getattr(response,'fp',None),'raw',None),'_sock',None)
            if sock is not None:sock.settimeout(seconds)
            piece=getattr(response,'read1',response.read)(min(65536,2_000_001-len(data)))
            if not piece:break
            data.extend(piece)
            if len(data)>2_000_000:raise ValueError('Provider response too large')
        data=bytes(data)
        if as_json:
            return json.loads(data)
        from bs4 import BeautifulSoup
        soup = BeautifulSoup(data, 'html.parser')
        soup._flow_source_url = response.geturl()
        return soup

def published_date(row, browser):
    known = parse_date(row.get('date'))
    if known is not None:
        return known
    method = getattr(browser, 'fetch_video_date', None)
    if method:
        known = parse_date(method(row['url']))
        if known is not None:
            return known
    soup = public_html(row['url'])
    for selector, attribute in [('meta[itemprop="datePublished"]', 'content'), ('meta[property="video:release_date"]', 'content'), ('time[datetime]', 'datetime')]:
        element = soup.select_one(selector)
        known = parse_date(element.get(attribute)) if element else None
        if known is not None:
            return known
    # Unknown dates must stay in review; a recently discovered old page is not
    # proof that the video was published after the watcher's baseline.
    return None

_catalog_profile_cache={}

def avchecker_metadata(code,html=None):
    """Supplement release credits from the exact work's cast block only."""
    requested=code.strip().upper()
    if not re.fullmatch(r'[A-Z0-9_-]{2,80}',requested):raise ValueError('This code format needs a configured metadata provider')
    source='https://av-checker.com/work/'+requested.lower()+'/'
    if html is None:soup=public_html(source,allowed_hosts={'av-checker.com','www.av-checker.com'},timeout=8)
    else:
        from bs4 import BeautifulSoup
        soup=BeautifulSoup(html,'html.parser')
    identifiers=soup.select('.avc-workhead__hinban')
    if len(identifiers)!=1 or identifiers[0].get_text(' ',strip=True).upper()!=requested:raise ValueError('The provider returned a different reference code')
    blocks=soup.select('.avc-cast')
    if len(blocks)!=1:raise ValueError('The provider did not return a recognized metadata page')
    entities=[];names=[]
    for column in blocks[0].select('.avc-cast__col'):
        label=column.select_one('.avc-cast__label')
        gender={'男優':'male','女優':'female'}.get(label.get_text(' ',strip=True) if label else '','unspecified')
        for anchor in column.select('a.avc-ptile[href]'):
            address=urllib.parse.urljoin(source,anchor['href']);parts=checked_url(address)
            if parts.hostname not in {'av-checker.com','www.av-checker.com'} or parts.port not in (None,443) or parts.query or parts.fragment or not re.fullmatch(r'/(actor|actress)/[a-zA-Z0-9_%~-]+/',parts.path):raise ValueError('Invalid credited performer identity')
            name_node=anchor.select_one('.avc-name__base')
            name=name_node.get_text(' ',strip=True) if name_node else ''
            if not name or len(name)>80:raise ValueError('Invalid credited performer identity')
            aliases=list(dict.fromkeys(item.get_text(' ',strip=True) for item in anchor.select('.avc-name__alias') if item.get_text(' ',strip=True)))
            if len(aliases)>30 or any(len(alias)>80 for alias in aliases):raise ValueError('Invalid credited performer identity')
            entities.append({'kind':'performer','provider':'avchecker','sourceId':parts.path,'sourceUrl':address,'name':name,'originalName':name,'aliases':aliases,'gender':gender})
            if name not in names:names.append(name)
            if len(entities)>1024:raise ValueError('Invalid performer credits')
    if not entities:raise ValueError('The provider did not return a recognized metadata page')
    proof={'provider':'avchecker','referenceCode':requested,'sourceUrl':source,'fetchedAt':datetime.now(timezone.utc).isoformat().replace('+00:00','Z')}
    patch={'referenceCode':requested,'performers':names};project={'entities':entities,'original':{'performers':names},'creditSourceType':'community-catalog'}
    work=identifiers[0].find_parent(class_='avc-workhead')
    if work:
        for row in work.select('ul.avc-spec > li'):
            label=row.find('span',recursive=False)
            if not label:continue
            key=label.get_text(' ',strip=True);value=row.get_text(' ',strip=True)[len(key):].strip()
            if key=='\u914d\u4fe1\u958b\u59cb':
                match=re.fullmatch(r'(\d{4})\u5e74(\d{1,2})\u6708(\d{1,2})\u65e5',value)
                if match:
                    try:project['releaseDate']=datetime(*map(int,match.groups())).strftime('%Y-%m-%d')
                    except ValueError:pass
            elif key=='\u30e1\u30fc\u30ab\u30fc' and value:
                patch['studio']=bounded_text(value,255);project['original']['studio']=value
        products={}
        for anchor in work.select('a[href]'):
            try:
                address=_avdanyu_https_url(anchor['href'],{'al.fanza.co.jp','www.dmm.co.jp','video.dmm.co.jp'})
                targets=urllib.parse.parse_qs(address.query,keep_blank_values=True).get('lurl',[]) if address.hostname=='al.fanza.co.jp' else [anchor['href']]
                if len(targets)!=1:continue
                cid=_release_product_cid(targets[0])
                if cid:products[cid]=targets[0]
            except (ValueError,TypeError):continue
        if len(products)==1:
            cid,product=next(iter(products.items()));project['contentId']=cid;project['preferredProduct']={'contentId':cid,'sourceUrl':product}
        project['fieldProvenance']={field:proof.copy() for field in ['releaseDate','contentId'] if project.get(field)}
    return {'provider':'avchecker','referenceCode':requested,'patch':patch,
            'provenance':{field:proof.copy() for field in patch},'projectData':project}

def releaseindex_performer(native,listing=None,profile=None):
    """Resolve a credited native name only through an exact profile alias."""
    if not isinstance(native,str) or not native.strip() or latin_text(native) or len(native)>80:raise ValueError('Invalid native performer name')
    key=('releaseindex',native)
    if listing is None and profile is None and key in _catalog_profile_cache:return _catalog_profile_cache[key].copy()
    from bs4 import BeautifulSoup
    hosts={'releaseindex.app'}
    soup=public_html('https://releaseindex.app/search?'+urllib.parse.urlencode({'q':native,'gender':'all'}),allowed_hosts=hosts,timeout=8) if listing is None else BeautifulSoup(listing,'html.parser')
    links=set()
    for anchor in soup.select('a[href]'):
        if not anchor['href'].startswith(('/performer/','https://releaseindex.app/performer/')):continue
        address=urllib.parse.urljoin('https://releaseindex.app/',anchor['href']);parts=checked_url(address)
        if parts.hostname=='releaseindex.app' and parts.port in (None,443) and re.fullmatch(r'/performer/[a-z0-9-]+',parts.path) and not parts.query:links.add(address)
    if not 1<=len(links)<=5:raise ValueError('Performer profile is missing or ambiguous')
    matches=[]
    for source in sorted(links):
        soup=public_html(source,allowed_hosts=hosts,timeout=8) if profile is None else BeautifulSoup(profile,'html.parser')
        heading=soup.select_one('h1.person-hero-name');aliases=soup.select_one('.person-aliases')
        if not heading or not aliases:raise ValueError('Performer profile identity mismatch')
        name=heading.get_text(' ',strip=True);label=aliases.select_one('.aliases-label')
        if not label or label.get_text(' ',strip=True)!='Also credited as:':raise ValueError('Performer profile identity mismatch')
        label.extract();names=[value.strip() for value in aliases.get_text(' ',strip=True).split(',') if value.strip()]
        if native not in names:continue
        if not latin_text(name) or len(name)>80:raise ValueError('Performer profile identity mismatch')
        matches.append({'provider':'releaseindex','sourceId':urllib.parse.urlsplit(source).path,'sourceUrl':source,'name':name,'originalName':native,'aliases':names[:30],'status':'verified','fetchedAt':datetime.now(timezone.utc).isoformat().replace('+00:00','Z')})
    # An inaccessible or malformed candidate must fail the whole check rather
    # than making an incomplete search appear to have one unique identity.
    if len(matches)!=1:raise ValueError('Performer profile is missing or ambiguous')
    result=matches[0]
    if listing is None and profile is None:
        if len(_catalog_profile_cache)>=128:_catalog_profile_cache.pop(next(iter(_catalog_profile_cache)))
        _catalog_profile_cache[key]=result.copy()
    return result

def wikidata_performer(native, search=None, records=None):
    """Resolve a credited name to one exact, explicitly adult-performer identity."""
    if not isinstance(native,str) or not native.strip() or latin_text(native) or len(native)>80:raise ValueError('Invalid native performer name')
    hosts={'www.wikidata.org'}
    if search is None:
        search=public_html('https://www.wikidata.org/w/api.php?'+urllib.parse.urlencode({'action':'wbsearchentities','search':native,'language':'ja','uselang':'en','type':'item','limit':6,'format':'json'}),allowed_hosts=hosts,as_json=True,timeout=8)
    hits=search.get('search',[])
    if search.get('search-continue') is not None or not isinstance(hits,list) or not 1<=len(hits)<=5:raise ValueError('Performer profile is missing or ambiguous')
    identifiers=[hit.get('id') for hit in hits]
    if len(set(identifiers))!=len(identifiers) or any(not isinstance(value,str) or not re.fullmatch(r'Q[1-9][0-9]*',value) for value in identifiers):raise ValueError('Performer profile identity mismatch')
    matches=[]
    for identifier in identifiers:
        source='https://www.wikidata.org/wiki/'+identifier
        payload=records[identifier] if records is not None else public_html('https://www.wikidata.org/wiki/Special:EntityData/'+identifier+'.json',allowed_hosts=hosts,as_json=True,timeout=8)
        entity=payload.get('entities',{}).get(identifier,{})
        if entity.get('id')!=identifier:raise ValueError('Performer profile identity mismatch')
        claims=entity.get('claims',{})
        def values(prop):return [statement.get('mainsnak',{}).get('datavalue',{}).get('value') for statement in claims.get(prop,[]) if statement.get('rank')!='deprecated']
        native_names=[entity.get('labels',{}).get('ja',{}).get('value')]+[value.get('text') for value in values('P1559') if isinstance(value,dict) and value.get('language')=='ja']
        if native not in native_names:continue
        if not any(isinstance(value,dict) and value.get('id')=='Q5' for value in values('P31')):continue
        if not any(isinstance(value,dict) and value.get('id') in {'Q488111','Q1079215'} for value in values('P106')):continue
        name=entity.get('labels',{}).get('en',{}).get('value','')
        if not latin_text(name) or len(name)>80:continue
        matches.append({'provider':'wikidata','sourceId':identifier,'sourceUrl':source,'name':name,'originalName':native,'aliases':list(dict.fromkeys(value for value in native_names if isinstance(value,str) and value)), 'status':'verified','fetchedAt':datetime.now(timezone.utc).isoformat().replace('+00:00','Z')})
    if len(matches)!=1:raise ValueError('Performer profile is missing or ambiguous')
    return matches[0]

def reuse_identity_hints(candidates, hints):
    """Only reuse server-validated evidence for names credited in this lookup."""
    if not candidates or not isinstance(hints,list):return
    credited={entity.get('originalName') or entity.get('name') for candidate in candidates for entity in candidate.get('projectData',{}).get('entities',[]) if entity.get('kind')=='performer'}
    for hint in hints[:1024]:
        if isinstance(hint,dict) and hint.get('status')=='verified' and hint.get('originalName') in credited and latin_text(hint.get('name')):
            candidates[0].setdefault('projectData',{}).setdefault('performerLookups',[]).append(hint.copy())

def enrich_cast_profiles(candidates, *, selected_providers=None):
    if selected_providers is None or 'javguru' in selected_providers:
        enrich_javguru_profiles(candidates)
    # An explicit catalog selection must not secretly broaden into other
    # profile services. Keep exact credited names when no selected profile
    # source can verify an English identity.
    if selected_providers is not None:return
    known={item.get('originalName') for candidate in candidates for item in candidate.get('projectData',{}).get('performerLookups',[]) if item.get('status')=='verified'}
    known.update(entity['originalName'] for candidate in candidates for entity in candidate.get('projectData',{}).get('entities',[])
                 if entity.get('kind')=='performer' and latin_text(entity.get('name')) and isinstance(entity.get('originalName'),str) and not latin_text(entity['originalName'])
                 and (entity.get('provider') in {'libredmm','r18dev','javtrailers'} or entity.get('identityEvidence')=='profile'))
    attempted=set()
    for candidate in candidates:
        data=candidate.get('projectData',{})
        for entity in data.get('entities',[]):
            if entity.get('kind')!='performer' or latin_text(entity.get('name')):continue
            native=entity.get('originalName') or entity.get('name')
            if not native or native in known or native in attempted:continue
            attempted.add(native)
            for provider,lookup in [('releaseindex',releaseindex_performer),('wikidata',wikidata_performer)]:
                deadline=_metadata_deadline.get()
                if deadline is not None and deadline-time.monotonic()<1:
                    data.setdefault('performerLookups',[]).append({'provider':provider,'originalName':native,'status':'deferred','reason':'identity_budget_exhausted'})
                    break
                budget=_metadata_deadline.set(min(deadline,time.monotonic()+10) if deadline is not None else time.monotonic()+10)
                try:
                    data.setdefault('performerLookups',[]).append(lookup(native));known.add(native);break
                except Exception as error:
                    data.setdefault('performerLookups',[]).append({'provider':provider,'originalName':native,'status':'unavailable','reason':type(error).__name__})
                finally:_metadata_deadline.reset(budget)
def javdatabase_performer(credit,html=None):
    source=credit['sourceUrl'];parts=checked_url(source)
    if parts.hostname not in {'javdatabase.com','www.javdatabase.com'} or parts.port not in (None,443) or not re.fullmatch(r'/idols/[a-z0-9-]+/',parts.path):raise ValueError('Untrusted performer profile')
    cache_key=(source,credit['name'])
    if html is None and cache_key in _catalog_profile_cache:return _catalog_profile_cache[cache_key].copy()
    if html is None:soup=public_html(source,allowed_hosts={'javdatabase.com','www.javdatabase.com'},language='en',timeout=8)
    else:
        from bs4 import BeautifulSoup
        soup=BeautifulSoup(html,'html.parser')
    heading=soup.select_one('h1.idol-name')
    name=re.sub(r'\s*-\s*JAV Profile\s*$','',heading.get_text(' ',strip=True)).strip() if heading else ''
    if name.casefold()!=credit['name'].strip().casefold() or not latin_text(name):raise ValueError('Performer profile identity mismatch')
    labels={}
    for label in soup.select('.entry-content b,.entry-content strong'):
        key=label.get_text(' ',strip=True).rstrip(':').lower()
        if key not in {'jp','alt'}:continue
        pieces=[]
        for sibling in label.next_siblings:
            if getattr(sibling,'name',None) in {'b','strong','br'}:break
            pieces.append(sibling.get_text(' ',strip=True) if hasattr(sibling,'get_text') else str(sibling))
        labels[key]=' '.join(pieces).strip(' -\t\r\n')
    native=labels.get('jp','')
    if not native or latin_text(native) or len(native)>80:raise ValueError('Performer profile has no original-name identity')
    aliases=[value.strip() for value in labels.get('alt','').split(',') if value.strip()]
    result={'provider':'javdatabase','sourceId':parts.path,'sourceUrl':source,'name':name,'originalName':native,'aliases':aliases[:30],
            'status':'verified','fetchedAt':datetime.now(timezone.utc).isoformat().replace('+00:00','Z')}
    if html is None:
        if len(_catalog_profile_cache)>=128:_catalog_profile_cache.pop(next(iter(_catalog_profile_cache)))
        _catalog_profile_cache[cache_key]=result.copy()
    return result


def english_catalog_metadata(code,provider,html=None,*,fetch_profiles=None):
    """Read a catalog's explicit title and credit fields, not page summaries."""
    requested=code.strip().upper()
    if not re.fullmatch(r'[A-Z0-9_-]{2,80}',requested):raise ValueError('This code format needs a configured metadata provider')
    if provider=='javdatabase':
        source='https://www.javdatabase.com/movies/'+requested.lower()+'/'
        hosts={'javdatabase.com','www.javdatabase.com'}
    elif provider=='javmost':
        source='https://www.javmost.ws/'+requested+'/'
        hosts={'javmost.ws','www.javmost.ws','javmost.com','www.javmost.com'}
    else:raise ValueError('Unknown metadata provider')
    if fetch_profiles is None:fetch_profiles=html is None
    if html is None:soup=public_html(source,allowed_hosts=hosts,language='en',timeout=8)
    else:
        from bs4 import BeautifulSoup
        soup=BeautifulSoup(html,'html.parser')
    patch={'referenceCode':requested};project={'locale':'en','original':{},'entities':[],'englishTitleSource':'source-published','titleTranslationStatus':'not-declared'}
    if provider=='javdatabase':
        article=soup.select_one('.entry-content')
        if article is None:raise ValueError('The provider did not return a recognized metadata page')
        fields={}
        for label in article.select('b,strong'):
            key=label.get_text(' ',strip=True).rstrip(':').strip().lower()
            if key not in {'title','dvd id','content id','release date','runtime','studio','director','genre(s)','idol(s)/actress(es)','jav series'}:continue
            row=label.parent;value=row.get_text(' ',strip=True)[len(label.get_text(' ',strip=True)):].lstrip(': ').strip()
            if key in fields:raise ValueError('The provider did not return one exact reference-code match')
            fields[key]=(row,value)
        if fields.get('dvd id',(None,''))[1].upper()!=requested:raise ValueError('The provider returned a different reference code')
        title=fields.get('title',(None,''))[1]
        rows=[(kind,fields[label][0]) for kind,label in [('performer','idol(s)/actress(es)'),('tag','genre(s)'),('studio','studio'),('director','director'),('series','jav series')] if label in fields]
        for key,label in [('contentId','content id'),('releaseDate','release date'),('director','director')]:
            if label in fields and fields[label][1]:project[key]=fields[label][1]
        runtime=fields.get('runtime',(None,''))[1]
        if re.fullmatch(r'\d+\s*(?:minutes?|mins?)',runtime,re.I):project['durationMinutes']=int(re.search(r'\d+',runtime).group())
    else:
        header=soup.select_one('h1.page-header')
        if header is None or header.get_text(' ',strip=True).upper()!=requested:raise ValueError('The provider returned a different reference code')
        blocks=[block for block in soup.select('.card-block') if any(item.get_text(' ',strip=True).upper()==requested for item in block.select('h2.card-title'))]
        if len(blocks)!=1:raise ValueError('The provider did not return one exact reference-code match')
        article=blocks[0]
        titles=[item.get_text(' ',strip=True) for item in article.select('h2.card-title') if item.get_text(' ',strip=True).upper()!=requested]
        if len(titles)!=1:raise ValueError('The provider returned no title')
        title=titles[0];rows=[]
        for kind,part in [('performer','star'),('tag','category'),('tag','tag'),('studio','maker'),('director','director')]:
            for anchor in article.select('a[href]'):
                address=urllib.parse.urljoin(source,anchor['href'])
                if urllib.parse.urlsplit(address).path.startswith('/'+part+'/'):rows.append((kind,anchor))
    if not title or not latin_text(title) or title.upper()==requested:raise ValueError('The provider returned no title')
    patch['title']=bounded_text(title,1000);project['original']['title']=title
    values={}
    for kind,row in rows:
        anchors=[row] if row.name=='a' else row.select('a[href]')
        for anchor in anchors:
            address=urllib.parse.urljoin(source,anchor['href']);parts=checked_url(address)
            name=anchor.get_text(' ',strip=True)
            if not name or parts.hostname not in hosts or parts.port not in (None,443):continue
            if name not in values.setdefault(kind,[]):values[kind].append(name)
            project['entities'].append({'kind':kind,'provider':provider,'sourceId':bounded_text(parts.path,255),'name':bounded_text(name,255),'sourceUrl':address,'aliases':[]})
    for kind,field in [('performer','performers'),('tag','tags'),('studio','studio')]:
        if values.get(kind):patch[field]=[bounded_text(value,80) for value in values[kind]][:1024 if kind=='performer' else 24] if kind!='studio' else bounded_text(values[kind][0],255)
    for field in ['director','series']:
        if values.get(field):project[field]=bounded_text(', '.join(values[field]),255)
    if provider=='javdatabase' and fetch_profiles:
        project['performerLookups']=[]
        for entity in [item for item in project['entities'] if item['kind']=='performer'][:16]:
            try:
                profile=javdatabase_performer(entity);project['performerLookups'].append(profile)
                entity.update(originalName=profile['originalName'],aliases=profile['aliases'],identityEvidence='profile')
            except Exception:pass
    for entity in project['entities']:
        if entity['kind']=='performer':entity.setdefault('identityEvidence','source-credit')
    proof={'provider':provider,'referenceCode':requested,'sourceUrl':source,'fetchedAt':datetime.now(timezone.utc).isoformat().replace('+00:00','Z')}
    project['fieldProvenance']={field:proof.copy() for field in ['releaseDate','durationMinutes','director','series'] if project.get(field)}
    return {'provider':provider,'referenceCode':requested,'patch':patch,'provenance':{field:proof.copy() for field in patch},'projectData':project}


_AVDANYU_HOSTS = {'avdanyuwiki.com', 'www.avdanyuwiki.com'}
_AVDANYU_PRODUCT = '\u54c1\u756a'
_AVDANYU_MALE = {'\u51fa\u6f14AV\u7537\u512a', '\u51fa\u6f14\u7537\u512a', '\u7537\u512a'}
_AVDANYU_FEMALE = {'\u51fa\u6f14AV\u5973\u512a', '\u51fa\u6f14\u5973\u512a', '\u5973\u512a'}
_AVDANYU_EXCLUDE = 'aside,nav,footer,header,.related,.related-posts,.recommendations,.widget,.yarpp-related,script,style'

def _avdanyu_https_url(value, hosts):
    if not isinstance(value, str):
        raise ValueError('Missing source URL')
    url = urllib.parse.urlsplit(value)
    if url.scheme != 'https' or url.hostname not in hosts or url.username or url.password or url.port or url.fragment:
        raise ValueError('Untrusted source URL')
    return url

def _avdanyu_verified_content_id(code, identity):
    """Consume an already verified provider identity; never infer CID from code."""
    if not re.fullmatch(r'(?:C-[0-9]{4}|[A-Z]{2,12}-[0-9]{2,8})', code):
        raise ValueError('Invalid reference code')
    if not isinstance(identity, dict) or identity.get('provider') not in {'libredmm', 'r18dev'} or str(identity.get('referenceCode','')).upper() != code:
        raise ValueError('Unverified release identity')
    project = identity.get('projectData', {})
    if not isinstance(project,dict) or not isinstance(identity.get('provenance'),dict):
        raise ValueError('Unverified release identity')
    cid = project.get('contentId')
    if not isinstance(cid, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,120}', cid):
        raise ValueError('Missing exact product identity')
    proof = identity.get('provenance', {}).get('referenceCode', {})
    if not isinstance(proof,dict):
        raise ValueError('Release provenance mismatch')
    if proof.get('provider') != identity['provider'] or str(proof.get('referenceCode','')).upper() != code:
        raise ValueError('Release provenance mismatch')
    try:
        if not isinstance(proof.get('fetchedAt'), str):
            raise ValueError('Missing provenance date')
        fetched = datetime.fromisoformat(proof['fetchedAt'].replace('Z', '+00:00'))
        if fetched.tzinfo is None or fetched > datetime.now(timezone.utc):
            raise ValueError('Invalid provenance date')
    except (KeyError, TypeError):
        raise ValueError('Missing provenance date')
    if identity['provider'] == 'libredmm':
        origin = _avdanyu_https_url(proof.get('sourceUrl'), {'libredmm.com', 'www.libredmm.com'})
        if urllib.parse.unquote(origin.path) != '/api/v1/movies/' + code or origin.query:
            raise ValueError('Release provenance mismatch')
        preferred = project.get('preferredProduct', {})
        if not isinstance(preferred,dict):
            raise ValueError('Preferred product identity mismatch')
        if preferred.get('contentId') != cid:
            raise ValueError('Preferred product identity mismatch')
        product = _avdanyu_https_url(preferred.get('sourceUrl'), {'www.dmm.co.jp', 'video.dmm.co.jp'})
        ids = [v for k, values in urllib.parse.parse_qs(product.query, keep_blank_values=True).items() if k in {'id', 'cid'} for v in values]
        ids += re.findall(r'/(?:cid|id)=([^/]+)(?:/|$)', urllib.parse.unquote(product.path))
        if ids != [cid]:
            raise ValueError('Product identity mismatch')
    else:
        origin = _avdanyu_https_url(proof.get('sourceUrl'), {'r18.dev', 'www.r18.dev'})
        if origin.path != '/videos/vod/movies/detail/-/combined=' + cid + '/json' or origin.query:
            raise ValueError('Release provenance mismatch')
    return cid

def _avdanyu_fields(article):
    from bs4 import BeautifulSoup, NavigableString
    content = BeautifulSoup(str(article), 'html.parser').find('article')
    for node in content.select(_AVDANYU_EXCLUDE + ',article'):
        node.decompose()
    content = content.select_one('.entry-content') or content
    for br in content.select('br'):
        br.replace_with(NavigableString('\n'))
    for node in content.select('p,tr,li,div,dd,dt'):
        node.append(NavigableString('\n'))
    text = content.get_text(' ', strip=False)
    fields = []
    for line in text.splitlines():
        line = ' '.join(line.split())
        if not line:
            continue
        match = re.match(r'^([^:\uff1a]{1,40})\s*[:\uff1a]\s*(.*?)\s*$', line)
        if match:
            label = re.sub(r'\s+', '', match.group(1))
            fields.append((label, match.group(2)))
        # Do not pull unlabelled adjacent paragraphs into a credit row.
    return fields

def _avdanyu_credit_names(value):
    if not value or re.search(r'[:\uff1a\x00-\x1f<>]', value):
        raise ValueError('Malformed credit row')
    chunks = re.split(r'[,\uff0c\u3001;\uff1b\t]+', value)
    names, unidentified = [], []
    for chunk in chunks:
        chunk = chunk.strip()
        # Historic source separates Japanese names by spaces. English names
        # keep their internal spaces and require explicit comma delimiters.
        pieces = chunk.split() if re.search(r'[\u3040-\u30ff\u3400-\u9fff]', chunk) and not re.search(r'[A-Za-z]', chunk) else [chunk]
        for name in pieces:
            if not name or len(name) > 80:
                raise ValueError('Invalid credit name')
            if name.casefold() in {'unknown', 'n/a', '-', '\u4e0d\u660e', '\u306a\u3057', '\u7121\u3057', '\u7d20\u4eba'}:
                unidentified.append(name)
                continue
            names.append(name)
    return names, unidentified

def _parse_avdanyu_metadata(code, identity, html, source_url, status=200):
    from bs4 import BeautifulSoup
    if status != 200:
        raise ValueError('Provider unavailable HTTP ' + str(status))
    cid = _avdanyu_verified_content_id(code, identity)
    url = _avdanyu_https_url(source_url, _AVDANYU_HOSTS)
    if url.query:
        if url.path != '/' or urllib.parse.parse_qs(url.query, keep_blank_values=True) != {'s': [cid]}:
            raise ValueError('Unbound search URL')
    elif not re.fullmatch(r'/[A-Za-z0-9_-]+/?', url.path):
        raise ValueError('Unrecognized article URL')
    if not isinstance(html, str) or len(html.encode('utf-8')) > 2_000_000:
        raise ValueError('Invalid metadata page size')
    if re.search(r'challenge-platform|cf-chl-|captcha|just a moment|age.verification', html, re.I):
        raise ValueError('Provider did not return a metadata page')
    soup = BeautifulSoup(html, 'html.parser')
    articles = soup.select('article')
    if len(articles) > 100:
        raise ValueError('Too many metadata articles')
    matches = []
    for article in articles:
        if article.find_parent('article') or any(article.find_parent(tag) for tag in ['aside', 'nav', 'footer', 'header']):
            continue
        if any(any(token in {'related', 'related-posts', 'recommendations', 'widget', 'yarpp-related'} for token in (p.get('class') or [])) for p in article.parents if hasattr(p, 'get')):
            continue
        fields = _avdanyu_fields(article)
        ids = [value for label, value in fields if label == _AVDANYU_PRODUCT]
        if ids == [cid]:
            matches.append(fields)
        elif cid in ids:
            raise ValueError('Conflicting product identities in article')
    if len(matches) != 1:
        raise ValueError('Expected one exact product article')
    credits, unidentified = [], []
    seen = set()
    for label, value in matches[0]:
        gender = 'male' if label in _AVDANYU_MALE else 'female' if label in _AVDANYU_FEMALE else None
        if not gender:
            continue
        row_names, row_unidentified = _avdanyu_credit_names(value)
        unidentified.extend({'gender': gender, 'marker': marker} for marker in row_unidentified)
        if len(credits) + len(unidentified) > 1024:
            raise ValueError('Credit limit exceeded')
        for name in row_names:
            key = (gender, name)
            if key in seen:
                continue
            seen.add(key)
            credits.append({'name': name, 'gender': gender})
            if len(credits) + len(unidentified) > 1024:
                raise ValueError('Credit limit exceeded')
    if not credits:
        raise ValueError('No explicit performer credits')
    names = list(dict.fromkeys(c['name'] for c in credits))
    fetched = datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')
    proof = {'provider': 'avdanyu', 'referenceCode': code, 'sourceUrl': source_url, 'fetchedAt': fetched}
    unidentified = [{**row, 'provenance': proof.copy()} for row in unidentified]
    entities = [{'kind': 'performer', 'provider': 'avdanyu', 'name': c['name'], 'originalName': c['name'], 'gender': c['gender'],
                 'sourceId': 'credit:' + cid + ':' + c['gender'] + ':' + hashlib.sha256(c['name'].encode()).hexdigest()[:24],
                 'identityType': 'release-credit', 'aliases': [], 'sourceUrl': source_url} for c in credits]
    return {'provider': 'avdanyu', 'referenceCode': code, 'patch': {'referenceCode': code, 'performers': names},
            'provenance': {'referenceCode': proof.copy(), 'performers': proof.copy()},
            'projectData': {'referenceCode': code, 'contentId': cid, 'entities': entities, 'original': {'performers': names},
                            **({'unidentifiedCastCredits': unidentified} if unidentified else {}),
                            'identityProof': {'provider': identity['provider'], 'contentId': cid, 'sourceUrl': identity['provenance']['referenceCode']['sourceUrl']}}}


def avdanyu_metadata(code, identity=None, *, content_identity=None, html=None, source_url=None, status=200):
    """Read explicit public male/female credits for one verified DMM product."""
    if status!=200:raise ValueError('Provider unavailable HTTP '+str(status))
    requested=str(code).upper()
    if content_identity is not None:
        if identity is not None:
            raise ValueError('The provider did not return a matching release identifier')
        content_identity=_release_target(requested,content_identity)
        project={'contentId':content_identity['contentId']}
        if content_identity['provider']=='libredmm':project['preferredProduct']={'contentId':content_identity['contentId'],'sourceUrl':content_identity['productUrl']}
        identity={'provider':content_identity['provider'],'referenceCode':content_identity['referenceCode'],'projectData':project,
                  'provenance':{'referenceCode':{key:content_identity[key] for key in ['provider','referenceCode','sourceUrl','fetchedAt']}}}
    content=_avdanyu_verified_content_id(requested,identity)
    address=source_url or 'https://avdanyuwiki.com/?s='+urllib.parse.quote(content,safe='')
    # Check identity and address before network access. public_html supplies the
    # existing bounded HTTPS/redirect rules; challenge pages are never solved.
    parsed=_avdanyu_https_url(address,_AVDANYU_HOSTS)
    if parsed.query and (parsed.path!='/' or urllib.parse.parse_qs(parsed.query,keep_blank_values=True)!={'s':[content]}):
        raise ValueError('Unbound search URL')
    if not parsed.query and not re.fullmatch(r'/[A-Za-z0-9_-]+/?',parsed.path):
        raise ValueError('Unrecognized article URL')
    if html is None:
        page=public_html(address,allowed_hosts=_AVDANYU_HOSTS,language='ja',timeout=8)
        address=getattr(page,'_flow_source_url',None) or address
        html=str(page)
    return _parse_avdanyu_metadata(requested,identity,html,address,status)


def avdanyu_identity_candidate(code,candidates):
    for provider in ['r18dev','libredmm']:
        for candidate in candidates:
            if candidate.get('provider')!=provider:continue
            try:_avdanyu_verified_content_id(str(code).upper(),candidate)
            except (ValueError,TypeError,KeyError):continue
            return candidate
    return None


def jav321_metadata(code, html=None, source_url=None):
    """Only the exact release's information block supplies credits and fields."""
    requested=code.strip().upper()
    if not re.fullmatch(r'[A-Z0-9_-]{2,80}',requested):raise ValueError('This code format needs a configured metadata provider')
    hosts={'jav321.com','www.jav321.com','jp.jav321.com'}
    from bs4 import BeautifulSoup
    if html is None:
        soup=public_html('https://www.jav321.com/search',allowed_hosts=hosts,language='ja',timeout=8,form={'sn':requested})
        source_url=getattr(soup,'_flow_source_url',None)
    else:soup=BeautifulSoup(html,'html.parser')
    source_url=source_url or 'https://www.jav321.com/search?sn='+urllib.parse.quote(requested,safe='')
    address=checked_url(source_url)
    if address.hostname not in hosts or address.port not in (None,443):raise ValueError('The metadata provider redirected outside trusted hosts')
    heading=soup.select_one('.panel-heading h3')
    panel=heading.find_parent(class_='panel') if heading else None
    info=panel.select_one('.col-md-9') if panel else None
    if not heading or not info:raise ValueError('The provider did not return a recognized metadata page')
    fields={}
    cast_rows=[]
    cast_labels={'\u51fa\u6f14\u8005','\u5973\u512a','\u7537\u512a','actor','actors','actor(s)','cast','actress','actresses','actress(es)','male actor','male actors','female actor','female actors'}
    for label in info.select('b'):
        key=label.get_text(' ',strip=True).rstrip(':\uff1a').strip().casefold()
        fragments=[]
        for sibling in label.next_siblings:
            if getattr(sibling,'name',None) in {'br','b','div','section'}:break
            fragments.append(str(sibling))
        parsed=BeautifulSoup(''.join(fragments),'html.parser')
        fields.setdefault(key,[]).append(parsed)
        if key in cast_labels:cast_rows.append(parsed)
    def field(*labels):
        rows=[row for label in labels for row in fields.get(label,[])]
        return rows[0] if len(rows)==1 else None
    def value(*labels):
        row=field(*labels)
        return row.get_text(' ',strip=True).lstrip(':\uff1a').strip() if row else ''
    identity=value('\u54c1\u756a','product id','id')
    if identity.upper()!=requested:raise ValueError('The provider returned a different reference code')
    title=re.sub(r'^\s*\[?'+re.escape(requested)+r'\]?\s*[-:|]?\s*','',heading.get_text(' ',strip=True),flags=re.I).strip()
    if not title:raise ValueError('The provider returned no title')
    patch={'referenceCode':requested,'title':bounded_text(title,1000)}
    project={'locale':'ja','original':{'title':title},'entities':[]}
    cast=BeautifulSoup('\u00a0'.join(str(row) for row in cast_rows),'html.parser') if cast_rows else None
    if cast:
        # Delimiters separate unlinked credits, but punctuation/NBSP inside an
        # actual performer link belongs to that one credited name.
        linked={}
        for index,anchor in enumerate(cast.select('a')):
            marker='FLOWCASTTOKEN'+str(index)+'END'
            linked[marker]=' '.join(anchor.get_text(' ',strip=True).split())
            anchor.replace_with(marker)
        names=[linked.get(name.strip().lstrip(':\uff1a').strip(),name) for name in re.split(r'[\u00a0\u3001,\uff0c/\uff06&]+',cast.get_text('\u00a0',strip=True))]
        names=[' '.join(re.sub(r'[\u2640\u2642]','',name).strip().lstrip(':\uff1a').split()) for name in names]
        names=list(dict.fromkeys(name for name in names if name))
        if any(len(name.encode('utf-16-le'))//2>80 for name in names) or len(names)>1024:raise ValueError('The provider did not return a recognized metadata page')
        if names:
            patch['performers']=names
            for name in names:
                source_id='credit/'+requested+'/'+hashlib.sha256(name.encode('utf-8')).hexdigest()[:24]
                project['entities'].append({'kind':'performer','provider':'jav321','sourceId':source_id,'sourceUrl':source_url,'name':name,'originalName':name,'aliases':[]})
    for target,labels in [('studio',('\u30e1\u30fc\u30ab\u30fc','maker','studio'))]:
        text=value(*labels)
        if text:patch[target]=bounded_text(text,255)
    genre=field('\u30b8\u30e3\u30f3\u30eb','genre')
    if genre:
        tags=[anchor.get_text(' ',strip=True) for anchor in genre.select('a[href]')]
        tags=list(dict.fromkeys(tag for tag in tags if tag))
        if tags:patch['tags']=[bounded_text(tag,80) for tag in tags][:24]
    for target,labels in [('director',('\u76e3\u7763','director')),('series',('\u30b7\u30ea\u30fc\u30ba','series')),('label',('\u30ec\u30fc\u30d9\u30eb','label'))]:
        text=value(*labels)
        if text:project[target]=bounded_text(text,255)
    release=value('\u914d\u4fe1\u958b\u59cb\u65e5','\u767a\u58f2\u65e5','date')
    if re.fullmatch(r'\d{4}[-/]\d{2}[-/]\d{2}',release) and parse_date(release) is not None:project['releaseDate']=release.replace('/','-')
    runtime=re.search(r'\d{1,4}',value('\u53ce\u9332\u6642\u9593','runtime'))
    if runtime and 0<int(runtime[0])<=1440:project['durationMinutes']=int(runtime[0])
    # Explicit labels only: other panel bodies are recommendation grids, and
    # site-wide meta descriptions may advertise unrelated releases.
    description=value('\u8aac\u660e','\u5185\u5bb9','description','synopsis')
    if description and description not in {identity,title} and not re.search(r'window\.|function\(|adsby|adzone|videojs\(',description,re.I):patch['semanticDescription']=source_text(description)
    project['original'].update({key:value for key,value in patch.items() if key!='referenceCode'})
    proof={'provider':'jav321','referenceCode':requested,'sourceUrl':source_url,'fetchedAt':datetime.now(timezone.utc).isoformat().replace('+00:00','Z')}
    project['fieldProvenance']={key:proof.copy() for key in ['director','series','label','releaseDate','durationMinutes'] if project.get(key)}
    return {'provider':'jav321','referenceCode':requested,'patch':patch,'provenance':{key:proof.copy() for key in patch},'projectData':project}


def javguru_performer(credit, release_url, html=None):
    """Bind a release's explicit credit to its published bilingual profile."""
    hosts={'jav.guru','www.jav.guru'}
    source=credit.get('sourceUrl');parts=checked_url(source);release=checked_url(release_url)
    if parts.hostname not in hosts or parts.port is not None or parts.query or not re.fullmatch(r'/actress/[a-z0-9-]+/',parts.path):raise ValueError('Untrusted performer profile')
    if credit.get('sourceId')!=parts.path or release.hostname not in hosts or release.port is not None or release.query or not re.fullmatch(r'/[1-9][0-9]*/[a-z0-9-]+/',release.path):raise ValueError('Unbound performer credit')
    key=('javguru',source,release_url,credit.get('name'))
    if html is None and key in _catalog_profile_cache:return _catalog_profile_cache[key].copy()
    if html is None:soup=public_html(source,allowed_hosts=hosts,language='en',timeout=8)
    else:
        from bs4 import BeautifulSoup
        soup=BeautifulSoup(html,'html.parser')
    final=getattr(soup,'_flow_source_url',None)
    if final is not None and final!=source:raise ValueError('Performer profile identity mismatch')
    headings=soup.select('.cp-info-col > h1.profile-h1');rows=soup.select('.cp-info-col > .cp-alias-row')
    if len(headings)!=1 or len(rows)!=1:raise ValueError('Performer profile identity mismatch')
    name=headings[0].get_text(' ',strip=True);row=rows[0];labels=row.select('strong')
    if len(labels)!=1 or labels[0].get_text(' ',strip=True)!='Alias:':raise ValueError('Performer profile identity mismatch')
    labels[0].extract();aliases=list(dict.fromkeys(value.strip() for value in row.get_text(' ',strip=True).split(',') if value.strip()))
    if not latin_text(name) or len(name)>80 or not 1<=len(aliases)<=30 or any(len(value)>80 for value in aliases):raise ValueError('Invalid performer profile names')
    if credit.get('name') not in [name,*aliases]:raise ValueError('Performer profile credit mismatch')
    natives=[value for value in aliases if re.search(r'[\u3040-\u30ff\u3400-\u9fff]',value) and not latin_text(value)]
    if not natives:raise ValueError('Performer profile has no original-name identity')
    # Only cards in this taxonomy's main filmography establish the backlink.
    matches=[]
    for anchor in soup.select('main#main.site-main > .row > .column > .inside-article > .imgg > a[href]'):
        address=urllib.parse.urljoin(source,anchor['href'])
        if address==release_url:matches.append(anchor)
    if not matches:raise ValueError('Performer profile does not credit this release')
    result={'provider':'javguru','sourceId':parts.path,'sourceUrl':source,'name':name,'originalName':natives[0],
            'aliases':list(dict.fromkeys([credit['name'],name,*aliases])),'status':'verified','fetchedAt':datetime.now(timezone.utc).isoformat().replace('+00:00','Z')}
    if len(result['aliases'])>30:raise ValueError('Invalid performer profile names')
    if html is None:
        if len(_catalog_profile_cache)>=1024:_catalog_profile_cache.pop(next(iter(_catalog_profile_cache)))
        _catalog_profile_cache[key]=result.copy()
    return result


def enrich_javguru_profiles(candidates):
    pending={};results={}
    for candidate in candidates:
        if candidate.get('provider')!='javguru':continue
        data=candidate.get('projectData',{});release=candidate.get('provenance',{}).get('performers',{}).get('sourceUrl')
        for entity in data.get('entities',[]):
            if entity.get('kind')!='performer' or entity.get('provider')!='javguru' or entity.get('identityEvidence')=='profile':continue
            key=(entity.get('sourceUrl'),release,entity.get('name'))
            pending.setdefault(key,[]).append((entity,data))
    if len(pending)>1024:raise ValueError('Credit limit exceeded')
    for key,entries in pending.items():
        entity,data=entries[0];deadline=_metadata_deadline.get()
        if deadline is not None and deadline-time.monotonic()<1:
            for _,owner in entries:owner.setdefault('performerLookups',[]).append({'provider':'javguru','sourceId':entity.get('sourceId'),'status':'deferred','reason':'identity_budget_exhausted'})
            continue
        budget=_metadata_deadline.set(min(deadline,time.monotonic()+10) if deadline is not None else time.monotonic()+10)
        try:results[key]=javguru_performer(entity,key[1])
        except Exception as error:
            for _,owner in entries:owner.setdefault('performerLookups',[]).append({'provider':'javguru','sourceId':entity.get('sourceId'),'status':'unavailable','reason':type(error).__name__})
        finally:_metadata_deadline.reset(budget)
    owners={}
    for key,result in results.items():
        for value in [result['originalName'],*result['aliases']]:
            if re.search(r'[\u3040-\u30ff\u3400-\u9fff]',value):owners.setdefault(value,set()).add(result['sourceId'])
    for key,result in results.items():
        if any(len(owners.get(value,set()))>1 for value in [result['originalName'],*result['aliases']]):
            for _,data in pending[key]:data.setdefault('performerLookups',[]).append({'provider':'javguru','sourceId':result['sourceId'],'status':'unavailable','reason':'conflicting_profile_aliases'})
            continue
        for entity,data in pending[key]:
            entity.update({field:result[field] for field in ['name','originalName','aliases']})
            entity['identityEvidence']='profile';entity['nameProvenance']={field:result[field] for field in ['provider','sourceId','sourceUrl','fetchedAt']}


def javguru_metadata(code, html=None, source_url=None):
    """Read source-published English fields, never infer a plot from post text."""
    requested=code.strip().upper()
    if not re.fullmatch(r'[A-Z0-9_-]{2,80}',requested):raise ValueError('This code format needs a configured metadata provider')
    hosts={'jav.guru','www.jav.guru'}
    if html is None:
        listing=public_html('https://jav.guru/?s='+urllib.parse.quote(requested,safe=''),allowed_hosts=hosts,language='en',timeout=8)
        links=[]
        for anchor in listing.select('.grid1 a[href],.entry-title a[href]'):
            address=urllib.parse.urljoin('https://jav.guru/',anchor['href']);parts=checked_url(address)
            if parts.hostname not in hosts or parts.port not in (None,443):continue
            if infer_reference_code(anchor.get_text(' ',strip=True),address)!=requested:continue
            if address not in links:links.append(address)
        if len(links)!=1:raise ValueError('The provider did not return one exact reference-code match')
        source_url=links[0];soup=public_html(source_url,allowed_hosts=hosts,language='en',timeout=8)
    else:
        from bs4 import BeautifulSoup
        soup=BeautifulSoup(html,'html.parser')
    source_url=source_url or 'https://jav.guru/?s='+urllib.parse.quote(requested,safe='')
    parsed=checked_url(source_url)
    if parsed.hostname not in hosts or parsed.port not in (None,443):raise ValueError('The metadata provider redirected outside trusted hosts')
    article=soup.select_one('.inside-article')
    if not article:raise ValueError('The provider did not return a recognized metadata page')
    fields={}
    for row in article.select('.infoleft li'):
        value=row.get_text(' ',strip=True)
        if ':' in value:fields[value.split(':',1)[0].strip().lower()]=(row,value.split(':',1)[1].strip())
    identity=next((fields[key][1] for key in ['dvd id','id code','code','id'] if key in fields),'')
    if identity.upper()!=requested:raise ValueError('The provider returned a different reference code')
    heading=article.select_one('.titl,h1.entry-title')
    title=heading.get_text(' ',strip=True) if heading else ''
    title=re.sub(r'^\s*\[?'+re.escape(requested)+r'\]?\s*[-:|]?\s*','',title,flags=re.I).strip()
    if not latin_text(title):raise ValueError('The provider returned no title')
    patch={'referenceCode':requested,'title':bounded_text(title,1000)}
    project={'locale':'en','original':{'title':title},'entities':[],'englishTitleSource':'source-published','titleTranslationStatus':'not-declared'}
    for target,labels,kind in [('performers',['actress','actresses','actors','actor','cast'],'performer'),('tags',['tags','genres'],'tag'),('studio',['studio label','studio'],'studio')]:
        row=next((fields[label][0] for label in labels if label in fields),None)
        if row is None:continue
        values=[]
        for anchor in row.select('a[href]'):
            name=anchor.get_text(' ',strip=True);address=urllib.parse.urljoin(source_url,anchor['href']);link=checked_url(address)
            if not name or link.hostname not in hosts or link.port not in (None,443):continue
            values.append(bounded_text(name,80 if target!='studio' else 255))
            project['entities'].append({'kind':kind,'provider':'javguru','sourceId':bounded_text(link.path,255),'name':bounded_text(name,255),'sourceUrl':address,'aliases':[]})
        if values:patch[target]=list(dict.fromkeys(values))[:1024 if target=='performers' else 24] if target!='studio' else values[0]
    for target,selector in [('semanticDescription','.synopsis,[itemprop="description"]'),('caption','[itemprop="caption"]')]:
        element=article.select_one(selector)
        if element:
            value=source_text(element.get_text(' ',strip=True))
            if latin_text(value):patch[target]=value
    for field,label in [('releaseDate','release date'),('series','series'),('director','director')]:
        if label in fields:project[field]=bounded_text(fields[label][1],255)
    proof={'provider':'javguru','referenceCode':requested,'sourceUrl':source_url,'fetchedAt':datetime.now(timezone.utc).isoformat().replace('+00:00','Z')}
    project['fieldProvenance']={field:proof.copy() for field in ['releaseDate','series','director'] if project.get(field)}
    return {'provider':'javguru','referenceCode':requested,'patch':patch,'provenance':{field:proof.copy() for field in patch},'projectData':project}


def _publisher_candidate(provider,code,url,patch,data):
    proof={'provider':provider,'referenceCode':code,'sourceUrl':url,
           'fetchedAt':datetime.now(timezone.utc).isoformat().replace('+00:00','Z')}
    data['referenceCode']=code
    data['fieldProvenance']={key:proof.copy() for key in ('releaseDate','durationMinutes','series','duration') if data.get(key)}
    return {'provider':provider,'referenceCode':code,'patch':patch,
            'provenance':{key:proof.copy() for key in patch},'projectData':data}


def fc2_metadata(code,html=None):
    """An FC2 seller is not an actor. Accept only the product's own structured metadata."""
    from bs4 import BeautifulSoup
    code=code.upper()
    match=re.fullmatch(r'FC2-PPV-(\d{5,10})',code)
    if not match:raise ValueError('This code format needs a configured metadata provider')
    number=match[1];host='adult.contents.fc2.com'
    url='https://'+host+'/article/'+number+'/'
    page=public_html(url,allowed_hosts={host},language='en') if html is None else BeautifulSoup(html,'html.parser')
    if (getattr(page,'_flow_source_url',None) or url)!=url or [m.get('content') for m in page.select('meta[property="og:url"]')]!=[url]:
        raise ValueError('The provider returned a different reference code')
    products=[]
    for script in page.select('script[type="application/ld+json"]'):
        try:record=json.loads(script.string or '')
        except ValueError:continue
        if isinstance(record,dict) and record.get('@type')=='Product':products.append(record)
    if len(products)!=1:raise ValueError('The provider did not return one exact reference-code match')
    product=products[0]
    if str(product.get('sku'))!=number or str(product.get('productID'))!=number or product.get('@id')!='article:'+number:
        raise ValueError('The provider returned a different reference code')
    title=source_text(product.get('name'))
    if not title or title.upper()==code:raise ValueError('The provider returned no title')
    patch={'referenceCode':code,'title':title}
    original={'title':title};data={'original':original,'locale':'ja'}
    description=source_text(product.get('description'))
    if description and description.upper()!=code and description!=title:
        original['semanticDescription']=description
        if latin_text(description):patch['semanticDescription']=description
    tags=list(dict.fromkeys(n.get_text(' ',strip=True) for n in page.select('.items_article_TagArea a.tag')))
    tags=[t for t in tags if 0<len(t)<=80]
    if tags:
        original['tags']=tags
        # Translate only unambiguous terms. Keep other originals as source evidence.
        aliases={'素人':'Amateur','人妻':'Married Woman','熟女':'Mature Woman','美脚':'Beautiful Legs','スレンダー':'Slender',
                 '巨乳':'Big Tits','美乳':'Beautiful Tits','美尻':'Beautiful Ass','フェラ':'Blowjob','口内発射':'Cum in Mouth',
                 'ごっくん':'Swallowing','ぶっかけ':'Bukkake','中出し':'Creampie','顔射':'Facial','手コキ':'Handjob',
                 'パイパン':'Shaved','野外':'Outdoors','個人撮影':'Amateur Filming','コスプレ':'Cosplay'}
        patch['tags']=[aliases.get(t,t) for t in tags]
    runtime=page.select_one('.items_article_info')
    duration=runtime.get_text(' ',strip=True) if runtime else ''
    if re.fullmatch(r'(?:\d{1,2}:)?[0-5]?\d:[0-5]\d',duration):
        seconds=sum(int(value)*60**i for i,value in enumerate(reversed(duration.split(':'))))
        if seconds:data.update(duration=duration,durationMinutes=max(1,round(seconds/60)))
    return _publisher_candidate('fc2',code,url,patch,data)


def studio_release_metadata(code,payload=None):
    """Use the distributor's entire date + release sequence, including leading zeroes."""
    code=code.upper()
    match=re.fullmatch(r'(MUSUME|PACOPACOMAMA)-(\d{6})-(\d{2,3})',code)
    if not match or len(match[3])!=(2 if match[1]=='MUSUME' else 3):
        raise ValueError('This code format needs a configured metadata provider')
    provider,studio=('10musume','10Musume') if match[1]=='MUSUME' else ('pacopacomama','PacoPacoMama')
    movie=match[2]+'_'+match[3];host='www.'+provider+'.com'
    url='https://'+host+'/dyn/phpauto/movie_details/movie_id/'+movie+'.json'
    if payload is None:payload=public_html(url,allowed_hosts={host},as_json=True)
    if not isinstance(payload,dict) or payload.get('MovieID')!=movie or payload.get('Status') is not True:
        raise ValueError('The provider returned a different reference code')
    release=datetime.strptime(payload['Release'],'%Y-%m-%d')
    if release.strftime('%m%d%y')!=match[2]:raise ValueError('The provider returned a different reference code')
    native=source_text(payload.get('Title'));english=source_text(payload.get('TitleEn'))
    if not (native or english):raise ValueError('The provider returned no title')
    patch={'referenceCode':code,'title':english or native,'studio':studio}
    original={'title':native or english,'studio':studio}
    data={'original':original,'locale':'ja','releaseDate':release.date().isoformat(),'entities':[],'englishTitleVerified':latin_text(english)}
    for field,source in [('semanticDescription','Desc'),('series','Series')]:
        ja=source_text(payload.get(source));en=source_text(payload.get(source+'En'))
        if ja and ja!=native:original[field]=ja
        if field=='series' and (en or ja):data[field]=en or ja
        if field=='semanticDescription' and en and en!=english:patch[field]=en
    if type(payload.get('Duration')) is int and payload['Duration']>0:
        data['durationMinutes']=max(1,round(payload['Duration']/60))
    for field,key in [('performers','Actresses'),('tags','UCNAME')]:
        for destination,suffix in [(original,'Ja' if field=='performers' else ''),(patch,'En')]:
            values=payload.get(key+suffix)
            if isinstance(values,list):
                names=[n.strip() for n in values if isinstance(n,str) and n.strip()]
                if names:destination[field]=list(dict.fromkeys(names))
    for key,person in (payload.get('ActressesList') or {}).items():
        if not re.fullmatch(r'\d+',key) or not isinstance(person,dict):continue
        name=source_text(person.get('NameEn'));native_name=source_text(person.get('NameJa'))
        if not (name or native_name):continue
        data['entities'].append({'kind':'performer','provider':provider,'sourceId':key,'name':name or native_name,
                                 'originalName':native_name,'aliases':[native_name] if native_name and name else [],'sourceUrl':url})
    return _publisher_candidate(provider,code,url,patch,data)


def javbus_metadata(code, html=None, source_url=None):
    if not re.fullmatch(r'[A-Za-z0-9_-]{2,80}', code):
        raise ValueError('This code format needs a configured metadata provider')
    source_url = source_url or 'https://www.javbus.com/en/' + urllib.parse.quote(code)
    if html is None:
        soup = public_html(source_url, allowed_hosts={'javbus.com', 'www.javbus.com'}, language='en')
    else:
        from bs4 import BeautifulSoup
        soup = BeautifulSoup(html, 'html.parser')
    info = soup.select_one('.info')
    if not info:
        raise ValueError('The provider did not return a recognized metadata page')
    fields = {}
    for paragraph in info.select('p'):
        header = paragraph.select_one('.header')
        if not header:
            continue
        label = header.get_text(' ', strip=True).rstrip(':：').lower()
        fields[label] = paragraph.get_text(' ', strip=True)[len(header.get_text(' ', strip=True)):].strip()
    returned = next((fields[k] for k in ['識別碼', '识别码', 'id'] if k in fields), '')
    if returned.upper() != code.strip().upper():
        raise ValueError('The provider returned a different reference code')
    title = soup.select_one('h3')
    if not title:
        raise ValueError('The provider returned no title')
    performers = list(dict.fromkeys(bounded_text(e.get_text(' ', strip=True), 80) for e in soup.select('.star-name a, a.avatar-box span') if e.get_text(' ', strip=True)))
    tags = list(dict.fromkeys(bounded_text(e.get_text(' ', strip=True), 80) for e in info.select('.genre a') if e.get_text(' ', strip=True)))[:24]
    studio = next((fields[k] for k in ['製作商', '制作商', 'studio'] if fields.get(k)), '')
    patch = {'referenceCode': returned, 'title': bounded_text(title.get_text(' ', strip=True), 1000)}
    if performers:
        patch['performers'] = performers
    if tags:
        patch['tags'] = tags
        patch['categories'] = tags.copy()
    if studio:
        patch['studio'] = bounded_text(studio, 255)
    provenance = {key: {'provider': 'javbus', 'referenceCode': returned, 'sourceUrl': source_url,
                         'fetchedAt': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')} for key in patch}
    return {'provider': 'javbus', 'referenceCode': returned, 'patch': patch, 'provenance': provenance,
            'projectData': {'releaseDate': bounded_text(next((fields[k] for k in ['發行日期', '发行日期', 'release date'] if fields.get(k)), ''), 64), 'referenceCode': returned}}

def javdb_with_hints(code,hints):
    for address in hints[:3] if isinstance(hints,list) else []:
        try:return javdb_metadata(code,source_url=address)
        except Exception:pass
    return javdb_metadata(code)

def javdb_metadata(code, html=None, source_url=None):
    """Read a public JavDB detail reached through an exact-code search result."""
    from bs4 import BeautifulSoup
    if not re.fullmatch(r'[A-Za-z0-9_-]{2,80}', code):
        raise ValueError('This code format needs a configured metadata provider')
    hosts = {'javdb.com', 'www.javdb.com'}
    if html is None and source_url is not None:
        parts=checked_url(source_url)
        if parts.hostname not in hosts or parts.port not in (None,443) or not re.fullmatch(r'/v/[A-Za-z0-9]+',parts.path) or parts.fragment or parts.query not in ('','locale=en'):raise ValueError('Untrusted performer profile')
        html=str(public_html(source_url,allowed_hosts=hosts,language='en'))
    if html is None:
        search = 'https://javdb.com/search?q=' + urllib.parse.quote(code, safe='') + '&f=all&locale=en'
        listing = public_html(search, allowed_hosts=hosts, language='en')
        links = set()
        for anchor in listing.select('a[href^="/v/"]'):
            label = anchor.select_one('.video-title strong')
            if label and label.get_text('', strip=True).upper() == code.upper():
                address = urllib.parse.urljoin(search, anchor.get('href', ''))
                parts = checked_url(address)
                if parts.hostname in hosts and re.fullmatch(r'/v/[A-Za-z0-9]+', parts.path) and not parts.query:
                    links.add(address)
        if len(links) != 1:
            raise ValueError('The provider did not return one exact reference-code match')
        source_url = links.pop() + '?locale=en'
        soup = public_html(source_url, allowed_hosts=hosts, language='en')
    else:
        soup = BeautifulSoup(html, 'html.parser')
        source_url = source_url or 'https://javdb.com/v/fixture'
    panel = soup.select_one('.movie-panel-info')
    if not panel:
        raise ValueError('The provider did not return a recognized metadata page')
    cast_labels={'演員','演员','actors','actor(s)','actor','cast','\u51fa\u6f14\u8005','actress','actresses','actress(es)','女優','女优','male actor','male actors','female actor','female actors','男優','男优','男演员','男演員','女演员','女演員'}
    fields = {}
    cast_rows=[]
    for block in panel.select('.panel-block'):
        label, value = block.select_one('strong'), block.select_one('.value')
        if label and value:
            key=label.get_text(' ', strip=True).rstrip(':\uFF1A').lower()
            fields[key] = value
            if key in cast_labels:cast_rows.append(value)
    cast_value=BeautifulSoup('<div>'+''.join(str(row) for row in cast_rows)+'</div>','html.parser').div if cast_rows else None
    def field(*labels):
        if any(label in cast_labels for label in labels):return cast_value
        return next((fields[label] for label in labels if label in fields), None)
    identity = field('番號', '番号', 'id')
    returned = identity.get_text('', strip=True) if identity else ''
    if returned.upper() != code.upper():
        raise ValueError('The provider returned a different reference code')
    heading = soup.select_one('.current-title') or soup.select_one('h2.title')
    if not heading or not heading.get_text(' ', strip=True):
        raise ValueError('The provider returned no title')
    patch = {'referenceCode': returned, 'title': bounded_text(heading.get_text(' ', strip=True), 1000)}
    studio = field('片商', 'studio', 'maker')
    if studio:
        patch['studio'] = bounded_text(studio.get_text(' ', strip=True), 255)
    for name, labels in [('performers', ('演員', '演员', 'actors', 'actor(s)')), ('tags', ('類別', '类别', 'tags'))]:
        value = field(*labels)
        if value:
            anchors=value.select('a')
            if name=='performers':
                anchors=[a for a in anchors if not a.get('href') or ((parts:=urllib.parse.urlsplit(urllib.parse.urljoin(source_url,a['href']))).scheme=='https' and parts.hostname in hosts and parts.port in (None,443) and re.fullmatch(r'/actors/[A-Za-z0-9_-]+',parts.path))]
            names = list(dict.fromkeys(bounded_text(a.get_text(' ', strip=True), 80) for a in anchors if a.get_text(' ', strip=True)))[:1024 if name=='performers' else 24]
            if names:
                patch[name] = names
    if patch.get('tags'):patch['categories']=patch['tags'].copy()
    project = {'referenceCode': returned}
    original={'title':heading.get_text(' ',strip=True),'studio':patch.get('studio',''),
              'performers':patch.get('performers',[]),'tags':patch.get('tags',[]),'categories':patch.get('categories',[])}
    entities=[]
    for kind,labels in [('performer',('演員','演员','actors','actor(s)')),('studio',('片商','studio','maker')),
                        ('series',('系列','series')),('tag',('類別','类别','tags')),('director',('導演','导演','director'))]:
        value=field(*labels)
        if value:
            for anchor in value.select('a[href]')[:1024 if kind=='performer' else 24]:
                address=urllib.parse.urljoin(source_url,anchor['href'])
                parsed=urllib.parse.urlsplit(address)
                facet=kind=='tag' and parsed.path=='/tags' and bool(parsed.query) and all(re.fullmatch(r'c\d+',key) for key,value in urllib.parse.parse_qsl(parsed.query))
                if parsed.hostname in hosts and (re.fullmatch(r'/(actors|makers|series|tags|directors)/[A-Za-z0-9_-]+',parsed.path) or facet):
                    name=bounded_text(anchor.get_text(' ',strip=True),255)
                    if name:
                        query=urllib.parse.urlencode(sorted(urllib.parse.parse_qsl(parsed.query))) if facet else ''
                        identity=parsed.path+'?'+query if facet else parsed.path.rsplit('/',1)[-1]
                        entities.append({'kind':kind,'provider':'javdb','sourceId':identity,
                                         'name':english_alias(name) or name,'originalName':name,
                                         'aliases':[english_alias(name)] if english_alias(name) and english_alias(name)!=name else [],
                                         'sourceUrl':urllib.parse.urlunsplit((parsed.scheme,parsed.netloc,parsed.path,query,''))})
    project.update(original=original,entities=entities,locale='en')
    for name, labels in [('releaseDate', ('日期', 'released date')), ('duration', ('時長', '时长', 'duration')),
                         ('director', ('導演', '导演', 'director')), ('series', ('系列', 'series')), ('label', ('\u767c\u884c\u5546','\u53d1\u884c\u5546','label'))]:
        value = field(*labels)
        if value:
            project[name] = bounded_text(value.get_text(' ', strip=True), 255)
    if project.get('duration'):
        minutes=re.fullmatch(r'\s*(\d{1,5})\s*(?:min(?:ute)?(?:s|\(s\))?\.?|\u5206\u9418|\u5206\u949f)?\s*',project['duration'],re.I)
        if minutes and int(minutes.group(1))>0:project['durationMinutes']=int(minutes.group(1))
    provenance = {key: {'provider': 'javdb', 'referenceCode': returned, 'sourceUrl': source_url,
                         'fetchedAt': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')} for key in patch}
    evidence=provenance['referenceCode']
    project['fieldProvenance']={key:evidence.copy() for key in ['releaseDate','durationMinutes','duration','director','series','label'] if project.get(key)}
    return {'provider': 'javdb', 'referenceCode': returned, 'patch': patch, 'provenance': provenance, 'projectData': project}


def javlibrary_metadata(code, html=None, source_url=None):
    """Read JavLibrary's English detail contract without a challenge bypass."""
    from bs4 import BeautifulSoup
    if not re.fullmatch(r'[A-Za-z0-9_-]{2,80}', code):
        raise ValueError('This code format needs a configured metadata provider')
    hosts={'javlibrary.com','www.javlibrary.com'}
    root='https://www.javlibrary.com/en/'
    if html is None:
        search=root+'vl_searchbyid.php?keyword='+urllib.parse.quote(code,safe='')
        soup=public_html(search,allowed_hosts=hosts,language='en',timeout=8)
        source_url=getattr(soup,'_flow_source_url',None) or search
        if not soup.select_one('#video_info'):
            matches=set()
            for anchor in soup.select('.video a[href]'):
                label=anchor.select_one('.id')
                if not label or label.get_text('',strip=True).upper()!=code.upper():continue
                address=urllib.parse.urljoin(root,anchor['href'])
                parts=checked_url(address)
                if parts.hostname not in hosts or parts.port not in (None,443):continue
                params=urllib.parse.parse_qs(parts.query)
                if set(params)=={'v'} and len(params['v'])==1 and re.fullmatch(r'[A-Za-z0-9]+',params['v'][0]):
                    matches.add(root+'?v='+params['v'][0])
                elif re.fullmatch(r'/en/jav[A-Za-z0-9]+\.html?',parts.path) and not parts.query:
                    matches.add('https://www.javlibrary.com'+parts.path)
            if len(matches)!=1:
                raise ValueError('The provider did not return one exact reference-code match')
            source_url=matches.pop()
            soup=public_html(source_url,allowed_hosts=hosts,language='en',timeout=8)
            source_url=getattr(soup,'_flow_source_url',None) or source_url
    else:
        soup=BeautifulSoup(html,'html.parser')
        source_url=source_url or root+'?v=fixture'
    if not soup.select_one('#video_info'):
        raise ValueError('The provider did not return a recognized metadata page')
    identity=soup.select_one('#video_id .text')
    returned=identity.get_text('',strip=True) if identity else ''
    if returned.upper()!=code.upper():
        raise ValueError('The provider returned a different reference code')
    heading=soup.select_one('#video_title a, h3.post-title a') or soup.select_one('title')
    if not heading:raise ValueError('The provider returned no title')
    title=heading.get_text(' ',strip=True).removesuffix(' - JAVLibrary').strip()
    title=re.sub(r'^\[?'+re.escape(returned)+r'\]?(?:\s*[-:]\s*|\s+)','',title,flags=re.I).strip()
    patch={'referenceCode':returned,'title':bounded_text(title,1000)}
    original={'title':title,'performers':[],'studio':'','categories':[],'tags':[]}
    project={'referenceCode':returned,'locale':'en','original':original,'entities':[]}
    def entity(kind,anchor,name=None,aliases=None):
        address=urllib.parse.urljoin(root,anchor.get('href',''))
        parts=checked_url(address)
        routes={'performer':('vl_star.php','s'),'studio':('vl_maker.php','m'),'label':('vl_label.php','l'),
                'director':('vl_director.php','d'),'series':('vl_series.php','s'),'tag':('vl_genre.php','g')}
        path,key=routes[kind];params=urllib.parse.parse_qs(parts.query)
        identity=params.get(key,[])
        if parts.hostname not in hosts or parts.port not in (None,443) or parts.path!='/en/'+path or set(params)!={key} or len(identity)!=1 or not re.fullmatch(r'[A-Za-z0-9_-]{1,120}',identity[0]):return
        raw_name=bounded_text(name or anchor.get_text(' ',strip=True),255)
        if not raw_name:return
        known=[bounded_text(alias,255) for alias in (aliases or []) if alias]
        display=english_alias(raw_name) or next((alias for alias in known if latin_text(alias)),raw_name)
        project['entities'].append({'kind':kind,'provider':'javlibrary','sourceId':identity[0],
            'name':display,'originalName':raw_name,'aliases':list(dict.fromkeys(known))[:30],
            'sourceUrl':root+path+'?'+urllib.parse.urlencode({key:identity[0]})})
        return display
    cast=soup.select('#video_cast .cast') or soup.select('#video_cast .star')
    names=[]
    if len(cast)>1024:raise ValueError('Invalid performer credits')
    for member in cast:
        anchor=member.select_one('.star a, a[href]')
        if not anchor:continue
        name=anchor.get_text(' ',strip=True)
        aliases=[alias.get_text(' ',strip=True).strip('() ') for alias in member.select('.alias')]
        original['performers'].append(name)
        names.append(bounded_text(entity('performer',anchor,name,aliases) or name,80))
    if names:patch['performers']=list(dict.fromkeys(names))
    genres=[]
    for anchor in soup.select('#video_genres .genre a')[:24]:
        name=anchor.get_text(' ',strip=True)
        if name:genres.append(bounded_text(name,80));entity('tag',anchor)
    if genres:
        patch['categories']=genres;patch['tags']=genres.copy()
        original['categories']=genres.copy();original['tags']=genres.copy()
    for kind,block in [('studio','video_maker'),('director','video_director'),('series','video_series'),('label','video_label')]:
        anchor=soup.select_one('#'+block+' a')
        if not anchor:continue
        name=anchor.get_text(' ',strip=True);display=entity(kind,anchor) or name
        if kind=='studio':patch['studio']=bounded_text(display,255);original['studio']=name
        else:project[kind]=bounded_text(display,255)
    date=soup.select_one('#video_date .text')
    if date and re.fullmatch(r'\d{4}-\d{2}-\d{2}',date.get_text('',strip=True)):
        project['releaseDate']=date.get_text('',strip=True)
    runtime=soup.select_one('#video_length .text')
    if runtime:
        minutes=runtime.get_text('',strip=True)
        if re.fullmatch(r'\d{1,5}',minutes) and int(minutes)>0:project['durationMinutes']=int(minutes)
    evidence={'provider':'javlibrary','referenceCode':returned,'sourceUrl':source_url,
              'fetchedAt':datetime.now(timezone.utc).isoformat().replace('+00:00','Z')}
    project['fieldProvenance']={key:evidence.copy() for key in ['releaseDate','durationMinutes','director','series','label'] if project.get(key)}
    return {'provider':'javlibrary','referenceCode':returned,'patch':patch,
            'provenance':{key:evidence.copy() for key in patch},'projectData':project}


def latin_text(value):
    if not isinstance(value,str):return False
    text=str(value or '').strip()
    return bool(text) and any(c.isalpha() for c in text) and all(not c.isalpha() or 'LATIN' in unicodedata.name(c,'') for c in text)


def english_alias(value):
    if not isinstance(value,str):return ''
    text=str(value or '').strip()
    if latin_text(text):
        return text
    for alias in re.findall(r'[（(]([^()（）]{1,255})[）)]',text):
        if latin_text(alias):
            return alias.strip()
    return ''


def english_studio_name(value):
    """Keep studio names concise and name-like; never publish a translated sentence as a label."""
    if not isinstance(value,str):return ''
    text=re.sub(r'\s+',' ',unicodedata.normalize('NFKC',value)).strip()
    # Verified English catalog name for this exact Japanese studio label.
    exact_aliases={unicodedata.normalize('NFKC','\u8d64\u9762\u5973\u5b50').casefold():'Red Face Girl'}
    if text.casefold() in exact_aliases:return exact_aliases[text.casefold()]
    name=english_alias(text)
    if not name:return ''
    name=re.sub(r'\s+',' ',unicodedata.normalize('NFKC',name)).strip(' \t\r\n-\u2013\u2014')
    if len(name)<2 or not latin_text(name):return ''
    words=re.findall(r"[^\W_]+(?:['\u2019.-][^\W_]+)*",name,flags=re.UNICODE)
    if len(name)>80 or len(words)>6:return ''
    if re.search(r'\b(?:who|which|because|although|whereas|as does|works only|only for|has lost|at the peak)\b',name,re.I):return ''
    return bounded_text(name,255)


def source_text(value, limit=1000):
    if not isinstance(value,str):return ''
    from bs4 import BeautifulSoup
    soup=BeautifulSoup(value,'html.parser')
    for element in soup.select('script,style'):element.decompose()
    return bounded_text(re.sub(r'\s+',' ',soup.get_text(' ',strip=True)).strip(),limit)


def descriptive_fields(patch, project, record):
    for target,keys in [('semanticDescription',['description_en','english_description','description','synopsis']),('caption',['caption_en','caption'])]:
        for key in keys:
            value=source_text(record.get(key))
            if not value:continue
            project.setdefault('original',{}).setdefault(target,value)
            if not latin_text(value):continue
            patch[target]=value
            break


def r18dev_metadata(code, lookup=None, detail=None, *, identity=None):
    release_identity=identity
    if not re.fullmatch(r'[A-Za-z0-9_-]{2,80}',code):
        raise ValueError('This code format needs a configured metadata provider')
    root='https://r18.dev/videos/vod/movies/detail/-/'
    hosts={'r18.dev','www.r18.dev'}
    if identity is not None:
        if identity.get('provider')!='libredmm' or identity.get('referenceCode','').upper()!=code.upper():raise ValueError('The provider did not return a matching release identifier')
        data=identity.get('projectData',{});preferred=data.get('preferredProduct',{});content=data.get('contentId')
        if not isinstance(content,str) or preferred.get('contentId')!=content:raise ValueError('The provider did not return a matching release identifier')
        product=checked_url(preferred.get('sourceUrl',''));ids=[value for key,values in urllib.parse.parse_qs(product.query).items() if key in {'id','cid'} for value in values]
        ids+=re.findall(r'/(?:cid|id)=([^/]+)(?:/|$)',urllib.parse.unquote(product.path))
        if product.hostname not in {'www.dmm.co.jp','video.dmm.co.jp'} or product.port not in (None,443) or ids!=[content]:raise ValueError('The provider did not return a matching release identifier')
        lookup={'content_id':content}
    lookup=lookup if lookup is not None else public_html(root+'dvd_id='+urllib.parse.quote(code.lower().replace('-',''),safe='')+'/json',allowed_hosts=hosts,as_json=True,language='en')
    content=lookup.get('content_id') if isinstance(lookup,dict) else None
    if not isinstance(content,str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,120}',content):
        raise ValueError('The provider did not return a matching release identifier')
    source=root+'combined='+content+'/json'
    detail=detail if detail is not None else public_html(source,allowed_hosts=hosts,as_json=True,language='en')
    returned=(detail.get('dvd_id') or (code if identity is not None else '')) if isinstance(detail,dict) else ''
    if not isinstance(detail,dict) or str(returned).strip().upper()!=code.strip().upper() or detail.get('content_id')!=content:
        raise ValueError('The provider did not return a matching release identifier')
    original={'title':str(detail.get('title_ja') or detail.get('title_en') or ''),'studio':str(detail.get('maker_name_ja') or ''),'performers':[],
              'tags':[str(v.get('name_ja') or '') for v in (detail.get('categories') or []) if isinstance(v,dict)],'categories':[str(v.get('name_ja') or v.get('name_en') or '') for v in (detail.get('categories') or []) if isinstance(v,dict)]}
    patch={'referenceCode':str(returned)}
    official=bool(detail.get('title_en')) and latin_text(detail['title_en'])
    actual_title=detail.get('title_en') if official else detail.get('title_ja')
    if isinstance(actual_title,str) and actual_title.strip() and actual_title.strip().upper()!=code.upper():
        patch['title']=bounded_text(actual_title,1000)
    if detail.get('maker_name_en') or detail.get('maker_name_ja'):patch['studio']=bounded_text(detail.get('maker_name_en') or detail['maker_name_ja'],255)
    entities=[]
    for kind,records in [('performer',(detail.get('actresses') or [])+(detail.get('actors') or [])),
                         ('director',detail.get('directors') or []),('tag',detail.get('categories') or [])]:
        english=[]
        if kind=='performer' and len(records)>1024:raise ValueError('Invalid performer credits')
        for entity in records[:1024 if kind=='performer' else 64]:
            if not isinstance(entity,dict):continue
            name=str(entity.get('name_romaji') or entity.get('name_en') or '')
            source_name=str(entity.get('name_kanji') or entity.get('name_ja') or name)
            if kind=='performer':original['performers'].append(source_name)
            if latin_text(name):english.append(bounded_text(name,80))
            elif kind=='performer' and source_name:english.append(bounded_text(source_name,80))
            identity=entity.get('id')
            if identity is not None and source_name:
                entry={'kind':kind,'provider':'r18dev','sourceId':str(identity),'name':name if latin_text(name) else source_name,
                       'originalName':source_name,'aliases':[name] if latin_text(name) and name!=source_name else [],'sourceUrl':source}
                image=entity.get('image_url')
                if isinstance(image,str) and urllib.parse.urlsplit(image).hostname in {'pics.dmm.co.jp','pics.dmm.com','pics.r18.com'} and image.startswith('https://'):
                    entry['imageUrl']=image
                entities.append(entry)
        if english and kind in {'performer','tag'}:
            patch['performers' if kind=='performer' else 'tags']=list(dict.fromkeys(english))[:1024 if kind=='performer' else 24]
            if kind=='tag':patch['categories']=patch['tags'].copy()
    for kind,prefix in [('studio','maker'),('series','series'),('label','label')]:
        identity=detail.get(prefix+'_id');name=detail.get(prefix+'_name_en');source_name=detail.get(prefix+'_name_ja')
        if identity is not None and (name or source_name):
            entities.append({'kind':kind,'provider':'r18dev','sourceId':str(identity),'name':name if latin_text(name) else str(source_name or name),
                             'originalName':str(source_name or name),'aliases':[name] if latin_text(name) and name!=source_name else [],'sourceUrl':source})
    project={'referenceCode':str(returned),'contentId':content,'releaseDate':detail.get('release_date'),'durationMinutes':detail.get('runtime_mins'),'original':original,'entities':entities,'englishTitleVerified':official and detail.get('title_en_is_machine_translation') is False,'englishTitleUsable':official,
             'englishTitleSource':'source-published','titleTranslationStatus':'declared-machine' if detail.get('title_en_is_machine_translation') is True else 'declared-non-machine' if detail.get('title_en_is_machine_translation') is False else 'not-declared'}
    for kind,prefix in [('series','series'),('label','label')]:
        if detail.get(prefix+'_name_en') or detail.get(prefix+'_name_ja'):project[kind]=detail.get(prefix+'_name_en') or detail[prefix+'_name_ja']
    directors=[entity['name'] for entity in entities if entity['kind']=='director']
    if directors:project['director']=', '.join(directors)
    descriptive_fields(patch,project,detail)
    if release_identity is not None:project['identityProof']={'provider':'libredmm','contentId':content,'sourceUrl':release_identity['provenance']['referenceCode']['sourceUrl'],'productUrl':preferred['sourceUrl']}
    provenance={key:{'provider':'r18dev','referenceCode':str(returned),'sourceUrl':source,
                     'fetchedAt':datetime.now(timezone.utc).isoformat().replace('+00:00','Z')} for key in patch}
    project['fieldProvenance']={key:provenance['referenceCode'].copy() for key in ['releaseDate','durationMinutes','director','series','label'] if project.get(key)}
    project['textSources']=[]
    for field,language,key in [('title','en','title_en'),('title','ja','title_ja'),('semanticDescription','en','description_en'),('semanticDescription','ja','description_ja'),('caption','en','caption_en'),('caption','ja','caption_ja')]:
        value=source_text(detail.get(key))
        if value:project['textSources'].append({'field':field,'language':language if language!='en' or latin_text(value) else 'original','value':value,'sourceField':key,
            'translationStatus':'declared-machine' if detail.get(key+'_is_machine_translation') is True else 'declared-non-machine' if detail.get(key+'_is_machine_translation') is False else 'not-declared',**provenance['referenceCode']})
    return {'provider':'r18dev','referenceCode':str(returned),'patch':patch,'provenance':provenance,'projectData':project}


def physical_edition_title(value):
    # Digital storefront exclusivity alone is not evidence of a physical bundle.
    return bool(re.search(r'(?i)photo\s*set|physical\s*(?:edition|bundle)|acrylic|\u751f\u5199\u771f|\u30a2\u30af\u30ea\u30eb|\u30d1\u30f3\u30c6\u30a3(?:\u30fc)?\u30bb\u30c3\u30c8',str(value)))


def libredmm_metadata(code,payload=None):
    """Read an exact LibreDMM work and its explicit preferred DMM product."""
    if not isinstance(code,str) or not re.fullmatch(r'[A-Za-z0-9_-]{2,80}',code):
        raise ValueError('This code format needs a configured metadata provider')
    def normalized(value):
        return re.sub('[\u2010\u2011\u2013\u2014_]','-',unicodedata.normalize('NFKC',str(value or ''))).strip().upper()
    requested=normalized(code)
    source='https://www.libredmm.com/api/v1/movies/'+urllib.parse.quote(requested,safe='')
    if payload is None:
        # Never burst retries or poll a provider's queued/429 response. Flow's
        # durable task backoff handles unavailable records between lookups.
        global _libredmm_last_request
        with _libredmm_request_lock:
            if _libredmm_last_request is not None:
                remaining=1-(time.monotonic()-_libredmm_last_request)
                if remaining>0:time.sleep(remaining)
            _libredmm_last_request=time.monotonic()
        payload=public_html(source,allowed_hosts={'libredmm.com','www.libredmm.com'},language='en',as_json=True,timeout=8)
    movie=payload.get('movie') if isinstance(payload,dict) else None
    if not isinstance(movie,dict) or payload.get('works'):
        raise ValueError('The provider did not return one exact reference-code match')
    identities=[normalized(movie[key]) for key in ['code','base_code'] if movie.get(key)]
    if not identities or any(identity!=requested for identity in identities):
        raise ValueError('The provider returned a different reference code')
    products=movie.get('products')
    if not isinstance(products,list) or not 1<=len(products)<=64:
        raise ValueError('The provider did not return a matching release identifier')
    preferred=[product for product in products if isinstance(product,dict) and product.get('preferred') is True]
    if len(preferred)!=1:
        raise ValueError('The provider did not return one exact reference-code match')
    primary=preferred[0];content=primary.get('content_id')
    if not isinstance(content,str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,120}',content):
        raise ValueError('The provider did not return a matching release identifier')
    product_url=primary.get('url')
    if not isinstance(product_url,str):raise ValueError('The provider did not return a matching release identifier')
    parsed=checked_url(product_url)
    if parsed.hostname not in {'www.dmm.co.jp','video.dmm.co.jp'} or parsed.port not in (None,443):
        raise ValueError('The provider did not return a matching release identifier')
    ids=[value for key,values in urllib.parse.parse_qs(parsed.query).items() if key in {'id','cid'} for value in values]
    ids+=re.findall(r'/(?:cid|id)=([^/]+)(?:/|$)',urllib.parse.unquote(parsed.path))
    if len(ids)!=1 or ids[0]!=content or physical_edition_title(primary.get('title','')):
        raise ValueError('The provider did not return a matching release identifier')
    title=movie.get('title')
    if not isinstance(title,str) or not title.strip() or normalized(title)==requested:
        raise ValueError('The provider returned no title')
    patch={'referenceCode':requested,'title':bounded_text(title,1000)}
    original={'title':title,'studio':'','performers':[],'tags':[],'categories':[]}
    project={'referenceCode':requested,'contentId':content,'locale':'ja','original':original,'entities':[],
             'preferredProduct':{'contentId':content,'service':bounded_text(primary.get('service',''),80),
                                 'floor':bounded_text(primary.get('floor',''),80),'sourceUrl':product_url}}
    for kind,key in [('performer','actresses'),('studio','makers'),('label','labels'),('series','series'),('director','directors'),('tag','genres')]:
        records=movie.get(key) or []
        if not isinstance(records,list):raise ValueError('The provider did not return a recognized metadata page')
        if kind=='performer' and len(records)>1024:raise ValueError('Invalid performer credits')
        names=[]
        for entry in records[:1024 if kind=='performer' else 64]:
            if not isinstance(entry,dict) or not isinstance(entry.get('name'),str) or not entry['name'].strip():continue
            name=bounded_text(entry['name'].strip(),255);names.append(name)
            identity=entry.get('id')
            if type(identity) is int and identity>0:
                project['entities'].append({'kind':kind,'provider':'libredmm','sourceId':str(identity),'name':name,
                                            'originalName':name,'aliases':[],'sourceUrl':source})
        names=list(dict.fromkeys(names))
        if kind=='performer' and names:patch['performers']=[bounded_text(name,80) for name in names];original['performers']=names
        elif kind=='studio' and names:patch['studio']=names[0];original['studio']=names[0]
        elif kind=='tag' and names:
            patch['categories']=[bounded_text(name,80) for name in names][:24];patch['tags']=patch['categories'].copy()
            original['categories']=names;original['tags']=names.copy()
        elif names:project[kind]=bounded_text(', '.join(names),255)
    date=movie.get('release_date')
    if isinstance(date,str) and re.fullmatch(r'\d{4}-\d{2}-\d{2}',date):
        try:datetime.strptime(date,'%Y-%m-%d');project['releaseDate']=date
        except ValueError:pass
    duration=movie.get('runtime_minutes')
    if type(duration) is int and 1<=duration<=10000:project['durationMinutes']=duration
    descriptive_fields(patch,project,movie)
    evidence={'provider':'libredmm','referenceCode':requested,'sourceUrl':source,
              'fetchedAt':datetime.now(timezone.utc).isoformat().replace('+00:00','Z')}
    project['fieldProvenance']={key:evidence.copy() for key in ['releaseDate','durationMinutes','director','series','label','contentId'] if project.get(key)}
    return {'provider':'libredmm','referenceCode':requested,'patch':patch,'provenance':{key:evidence.copy() for key in patch},'projectData':project}


_performer_profile_cache={}


def nuxt_records(soup, required):
    """Read bounded public SSR records without executing the site's JavaScript."""
    script=soup.select_one('script#__NUXT_DATA__[type="application/json"]')
    if script is None:raise ValueError('The provider did not return a recognized metadata page')
    data=json.loads(script.string or script.get_text())
    if not isinstance(data,list) or len(data)>40000:raise ValueError('Invalid metadata record graph')
    budget=20000
    def resolve(index, trail=()):
        nonlocal budget
        budget-=1
        if budget<0:raise ValueError('Metadata record graph exceeds the traversal budget')
        if type(index) is not int or index<0:return None
        if index>=len(data) or index in trail or len(trail)>16:raise ValueError('Invalid metadata record graph')
        item=data[index];trail=(*trail,index)
        if isinstance(item,dict):return {key:resolve(value,trail) for key,value in item.items() if key not in {'__proto__','constructor','prototype'}}
        if isinstance(item,list):
            if len(item)>256:raise ValueError('Invalid metadata record graph')
            if item and isinstance(item[0],str) and item[0] in {'Reactive','ShallowReactive','Ref','ShallowRef'}:
                return resolve(item[1],trail) if len(item)==2 else None
            return [resolve(value,trail) for value in item]
        return item
    return [resolve(index) for index,value in enumerate(data) if isinstance(value,dict) and set(required)<=value.keys()]


def javtrailers_performer(credit, soup=None):
    """Fetch the separate cast profile and bind all identity fields to its credit."""
    identity,slug,native=(credit.get(key) for key in ['_id','slug','jpName'])
    if not isinstance(identity,str) or not re.fullmatch(r'[a-f0-9]{24}',identity) or not isinstance(slug,str) or not re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*',slug) or len(slug)>120 or not isinstance(native,str) or not native.strip():
        raise ValueError('Invalid performer identity')
    key=(identity,slug,native,credit.get('link'));cached=_performer_profile_cache.get(key)
    if soup is None and cached and cached[0]>time.monotonic():
        if cached[1] is None:raise ValueError('English performer profile temporarily unavailable')
        return cached[1].copy()
    source='https://javtrailers.com/casts/'+slug
    try:
        page=soup if soup is not None else public_html(source,allowed_hosts={'javtrailers.com','www.javtrailers.com'},language='en',timeout=4)
        exact=[item for item in nuxt_records(page,['_id','slug','jpName','name']) if item.get('_id')==identity and item.get('slug')==slug and item.get('jpName')==native and item.get('link')==credit.get('link')]
        if len(exact)!=1 or not latin_text(exact[0].get('name')):raise ValueError('English performer profile identity did not match')
        result={'provider':'javtrailers','sourceId':identity,'name':bounded_text(exact[0]['name'],80),'originalName':native,
                'sourceUrl':source,'fetchedAt':datetime.now(timezone.utc).isoformat().replace('+00:00','Z'),'status':'verified'}
        _performer_profile_cache[key]=(time.monotonic()+86400,result)
        return result.copy()
    except Exception:
        _performer_profile_cache[key]=(time.monotonic()+300,None)
        raise
    finally:
        while len(_performer_profile_cache)>512:_performer_profile_cache.pop(next(iter(_performer_profile_cache)))


def javtrailers_metadata(code, identity, soup=None, *, fetch_profiles=True):
    """Use an explicit verified product ID, never guess a URL from a code."""
    if not isinstance(identity,dict):raise ValueError('The provider did not return a matching release identifier')
    requested=code.upper();project=identity.get('projectData',{}) if isinstance(identity,dict) else {}
    content=project.get('contentId');product=project.get('preferredProduct',{})
    if identity.get('provider')!='libredmm' or identity.get('referenceCode','').upper()!=requested or not isinstance(content,str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,120}',content) or product.get('contentId')!=content:
        raise ValueError('The provider did not return a matching release identifier')
    product_url=product.get('sourceUrl');parsed=checked_url(product_url)
    ids=[value for key,values in urllib.parse.parse_qs(parsed.query).items() if key in {'id','cid'} for value in values]
    ids+=re.findall(r'/(?:cid|id)=([^/]+)(?:/|$)',urllib.parse.unquote(parsed.path))
    if parsed.hostname not in {'www.dmm.co.jp','video.dmm.co.jp'} or parsed.port not in (None,443) or ids!=[content]:raise ValueError('The provider did not return a matching release identifier')
    source='https://javtrailers.com/video/'+content
    page=soup if soup is not None else public_html(source,allowed_hosts={'javtrailers.com','www.javtrailers.com'},language='en',timeout=8)
    exact=[item for item in nuxt_records(page,['contentId','dvdId','title','casts']) if item.get('contentId')==content and str(item.get('dvdId','')).upper()==requested]
    if len(exact)!=1:raise ValueError('The provider did not return one exact reference-code match')
    movie=exact[0];patch={'referenceCode':requested};entities=[];lookups=[]
    original={'title':movie.get('jpTitle',''),'performers':[],'studio':'','tags':[],'categories':[]}
    data={'referenceCode':requested,'contentId':content,'original':original,'entities':entities,'performerLookups':lookups,
          'englishTitleSource':'source-published','titleTranslationStatus':'not-declared',
          'identityProof':{'provider':'libredmm','sourceUrl':identity['provenance']['referenceCode']['sourceUrl'],'productUrl':product_url,'contentId':content}}
    if isinstance(movie.get('title'),str) and movie['title'].strip() and movie['title'].upper()!=requested and not physical_edition_title(movie['title']):patch['title']=bounded_text(movie['title'],1000)
    casts=movie.get('casts') or []
    if not isinstance(casts,list) or len(casts)>1024:raise ValueError('Invalid performer credits')
    names=[]
    profile_requests=0
    for index,credit in enumerate(casts):
        if not isinstance(credit,dict):continue
        native=credit.get('jpName') or credit.get('name');name=credit.get('name');actor_source=source
        if not isinstance(native,str) or not native.strip():continue
        original['performers'].append(native)
        if fetch_profiles and (index<3 or not latin_text(name)) and profile_requests<16:
            profile_requests+=1
            try:
                lookup=javtrailers_performer(credit);lookups.append(lookup);name=lookup['name'];actor_source=lookup['sourceUrl']
            except Exception:
                lookups.append({'provider':'javtrailers','sourceId':str(credit.get('_id','')),'status':'unavailable'})
        if latin_text(name):names.append(bounded_text(name,80))
        if isinstance(credit.get('_id'),str) and re.fullmatch(r'[a-f0-9]{24}',credit['_id']):
            entities.append({'kind':'performer','provider':'javtrailers','sourceId':credit['_id'],'name':name if latin_text(name) else native,
                             'originalName':native,'aliases':[native] if latin_text(name) else [],'sourceUrl':actor_source,
                             **({'externalIds':{'dmm':credit['link']}} if isinstance(credit.get('link'),str) and re.fullmatch(r'\d{1,20}',credit['link']) else {})})
    if names:patch['performers']=list(dict.fromkeys(names))
    for kind,key in [('studio','studio'),('series','series'),('tag','categories')]:
        records=movie.get(key) or [];records=records if isinstance(records,list) else [records];values=[];originals=[]
        for record in records[:64]:
            if not isinstance(record,dict):continue
            name=record.get('name');native=record.get('jpName') or name
            if not isinstance(native,str) or not native.strip():continue
            originals.append(native)
            if latin_text(name):values.append(bounded_text(name,80 if kind=='tag' else 255))
            if isinstance(record.get('_id'),str) and re.fullmatch(r'[a-f0-9]{24}',record['_id']):
                entities.append({'kind':kind,'provider':'javtrailers','sourceId':record['_id'],'name':name if latin_text(name) else native,'originalName':native,'aliases':[],'sourceUrl':source})
        if kind=='studio':
            if values:patch['studio']=values[0]
            if originals:original['studio']=originals[0]
        elif kind=='series' and values:data['series']=values[0]
        elif kind=='tag':
            original['tags']=originals;original['categories']=originals.copy()
            if values:patch['tags']=list(dict.fromkeys(values))[:24];patch['categories']=patch['tags'].copy()
    if isinstance(movie.get('duration'),(int,float)) and not isinstance(movie['duration'],bool) and 0<movie['duration']<=10000:data['durationMinutes']=int(movie['duration'])
    if latin_text(movie.get('director')):
        data['director']=bounded_text(movie['director'],255)
        if isinstance(movie.get('jpDirector'),str):original['director']=movie['jpDirector']
    date=movie.get('releaseDate')
    if isinstance(date,str) and re.fullmatch(r'\d{4}-\d{2}-\d{2}(?:T.*)?',date) and parse_date(date) is not None:data['releaseDate']=date[:10]
    descriptive_fields(patch,data,movie)
    evidence={'provider':'javtrailers','referenceCode':requested,'sourceUrl':source,'fetchedAt':datetime.now(timezone.utc).isoformat().replace('+00:00','Z')}
    data['fieldProvenance']={key:evidence.copy() for key in ['releaseDate','durationMinutes','director','series','contentId'] if key in data}
    return {'provider':'javtrailers','referenceCode':requested,'patch':patch,'provenance':{key:evidence.copy() for key in patch},'projectData':data}


def complete_cast(candidates, entities, ambiguous_names):
    """Union verified credits without making English availability membership."""
    def name_key(value):return re.sub(r'\s+','',unicodedata.normalize('NFKC',value)).casefold()
    def language_script(value):
        if re.search(r'[\u3040-\u30ff\u31f0-\u31ff]',value):return 'ja','Jpan'
        if re.search(r'[\uac00-\ud7af\u1100-\u11ff]',value):return 'ko','Kore'
        if re.search(r'[\u3100-\u312f\u31a0-\u31bf]',value):return 'zh-Hant','Bopo'
        if re.search(r'[\u3400-\u9fff\uf900-\ufaff]',value):return 'und','Hani'
        scripts=[('Arab',r'[\u0600-\u06ff\u0750-\u077f]'),('Cyrl',r'[\u0400-\u052f]'),('Grek',r'[\u0370-\u03ff]'),('Hebr',r'[\u0590-\u05ff]'),('Deva',r'[\u0900-\u097f]'),('Thai',r'[\u0e00-\u0e7f]')]
        for script,pattern in scripts:
            if re.search(pattern,value):return 'und',script
        if re.search(r'[A-Za-z\u00c0-\u024f]',value):return 'und','Latn'
        return 'und','Zyyy'
    def add_name_variant(person,value,source):
        if not isinstance(value,str) or not value.strip():return
        value=bounded_text(unicodedata.normalize('NFKC',value).strip(),80)
        language,script=language_script(value)
        variant={'value':value,'language':language,'script':script}
        if source:variant['source']=source.copy()
        key=(value,language,script,json.dumps(variant.get('source',{}),sort_keys=True))
        if not any((item.get('value'),item.get('language'),item.get('script'),json.dumps(item.get('source',{}),sort_keys=True))==key for item in person['nameVariants']):
            person['nameVariants'].append(variant)
    def dmm_id(entity):
        value=(entity.get('externalIds') or {}).get('dmm')
        if not value and entity.get('provider') in {'r18dev','libredmm'}:value=entity.get('sourceId')
        return str(int(value)) if isinstance(value,str) and re.fullmatch(r'[0-9]{1,20}',value) and int(value)>0 else None
    performers=[entity for entity in entities.values() if entity.get('kind')=='performer']
    verified_profile_names={name_key(value) for entity in performers if entity.get('identityEvidence')=='profile'
                            for value in [entity['name'],entity.get('originalName',''),*entity.get('aliases',[])] if isinstance(value,str) and value.strip()}
    native_ids={}
    for entity in performers:
        native=entity.get('originalName') or entity['name'];identity=dmm_id(entity)
        if identity:
            for value in [native,entity['name'],*entity.get('aliases',[])]:
                if isinstance(value,str) and value.strip():
                    native_ids.setdefault(name_key(value),set()).add(identity)
                    # A terminal parenthesized alias is usable only when an
                    # independently verified profile explicitly lists it.
                    alias=re.fullmatch(r'.+\(([^()]+)\)',unicodedata.normalize('NFKC',value).strip())
                    if alias and name_key(alias[1]) in verified_profile_names:
                        native_ids.setdefault(name_key(alias[1]),set()).add(identity)
    for entity in performers:
        native=entity.get('originalName') or entity['name'];ids=native_ids.get(name_key(native),set())
        if entity.get('identityEvidence')=='profile':
            ids=set().union(*(native_ids.get(name_key(value),set()) for value in [native,entity['name'],*entity.get('aliases',[])] if isinstance(value,str)))
        if entity.get('identityEvidence')=='profile' and len(ids)==1:
            for value in [entity['name'],*entity.get('aliases',[])]:
                if isinstance(value,str) and value.strip():native_ids.setdefault(name_key(value),set()).update(ids)
    ambiguous={name_key(value) for value in ambiguous_names}
    ambiguous.update(native for native,ids in native_ids.items() if len(ids)>1)
    proofs={candidate['provider']:candidate.get('provenance',{}).get('performers') or candidate.get('provenance',{}).get('referenceCode') for candidate in candidates}
    people={};own_names={}
    def add(key, name, native, aliases, provider, identity=None, entity=None):
        if not isinstance(name,str) or not name.strip():return
        name=bounded_text(name.strip(),80)
        person=people.setdefault(key,{'name':name,'originalNames':[],'aliases':[],'sources':[],'nameVariants':[]})
        person['identityVerified']=person.get('identityVerified',False) or provider not in {'javdatabase','javmost','javguru'} or bool(entity and entity.get('identityEvidence')=='profile')
        if latin_text(name) and not latin_text(person['name']):person['name']=name
        for value in [native,*aliases,name]:
            if isinstance(value,str) and value.strip() and value not in person['aliases']:person['aliases'].append(value)
        if isinstance(native,str) and native and native not in person['originalNames']:person['originalNames'].append(native)
        proof=proofs.get(provider) or {}
        source={'provider':provider,**({'sourceId':identity} if identity else {}),**{field:proof[field] for field in ['referenceCode','sourceUrl','fetchedAt'] if field in proof}}
        if source not in person['sources']:person['sources'].append(source)
        for value in [native,*aliases,name]:add_name_variant(person,value,source)
        if entity and name==person['name'] and isinstance(entity.get('nameProvenance'),dict):person['nameProvenance']=entity['nameProvenance']
        for value in [native,*aliases,name]:
            if isinstance(value,str):own_names.setdefault(provider,set()).add(name_key(value))
    for entity in performers:
        native=entity.get('originalName') or entity['name'];native_key=name_key(native);identity=dmm_id(entity)
        alias_ids=set().union(*(native_ids.get(name_key(value),set()) for value in [native,entity['name'],*entity.get('aliases',[])] if isinstance(value,str) and name_key(value) not in ambiguous))
        if identity:key=('dmm',identity)
        elif native_key not in ambiguous and len(alias_ids)==1:key=('dmm',next(iter(alias_ids)))
        elif native_key not in ambiguous:key=('native',native_key)
        else:key=('source',entity['provider'],entity['sourceId'])
        add(key,entity['name'],native,entity.get('aliases',[]),entity['provider'],entity['sourceId'],entity)
    for candidate in candidates:
        provider=candidate['provider'];raw=candidate.get('patch',{}).get('performers',[])
        if not isinstance(raw,list) or not proofs.get(provider):continue
        for value in raw:
            if not isinstance(value,str) or not value.strip() or name_key(value) in own_names.get(provider,set()):continue
            name=english_alias(value) or value;normalized=name_key(name)
            matches=[key for key,person in people.items() if any(name_key(alias)==normalized for alias in person['aliases'])]
            key=matches[0] if len(matches)==1 else ('credit',provider,normalized)
            add(key,name,value,[],provider)
    # A profile may improve a catalog's Romanization only through an exact
    # shared external identity. A spelling/alias match alone never selects it.
    def profile_name(entity):
        proof=entity.get('nameProvenance');name=entity.get('name')
        hosts={'javtrailers':'javtrailers.com','javdatabase':'javdatabase.com','releaseindex':'releaseindex.app','wikidata':'wikidata.org','javguru':'jav.guru'}
        if entity.get('identityEvidence')!='profile' or not isinstance(proof,dict) or not isinstance(name,str) or not latin_text(name) or len(name.encode('utf-16-le'))//2>80:return None
        if proof.get('provider') not in hosts or not isinstance(proof.get('sourceId'),str) or not proof['sourceId'].strip():return None
        try:
            address=urllib.parse.urlsplit(proof.get('sourceUrl',''));host=hosts[proof['provider']]
            if address.scheme!='https' or address.hostname not in {host,'www.'+host} or address.username or address.password or address.port or address.fragment:return None
            if address.query:return None
            provider=proof['provider'];source_id=proof['sourceId']
            if provider=='javtrailers' and (not re.fullmatch(r'[a-f0-9]{24}',source_id) or not re.fullmatch(r'/casts/[a-z0-9-]+',address.path)):return None
            if provider=='javdatabase' and (source_id!=address.path or not re.fullmatch(r'/idols/[a-z0-9-]+/',address.path)):return None
            if provider=='releaseindex' and (source_id!=address.path or not re.fullmatch(r'/performer/[a-z0-9-]+',address.path)):return None
            if provider=='wikidata' and (not re.fullmatch(r'Q[1-9][0-9]*',source_id) or address.path!='/wiki/'+source_id):return None
            if provider=='javguru' and (source_id!=address.path or not re.fullmatch(r'/actress/[a-z0-9-]+/',address.path)):return None
            fetched=datetime.fromisoformat(proof['fetchedAt'].replace('Z','+00:00'))
            if fetched.tzinfo is None or fetched>datetime.now(timezone.utc):return None
        except (ValueError,TypeError,KeyError,AttributeError):return None
        return name.strip(),proof
    exact_profiles={};exact_catalog={};profile_attempts=set()
    for entity in performers:
        identity=dmm_id(entity)
        if not identity:continue
        if entity.get('identityEvidence')=='profile':profile_attempts.add(identity)
        choice=profile_name(entity)
        if choice:
            name,proof=choice;key=' '.join(unicodedata.normalize('NFKC',name).split()).casefold()
            exact_profiles.setdefault(identity,{}).setdefault(key,[]).append((name,proof))
        elif entity.get('identityEvidence')!='profile' and latin_text(entity.get('name')):
            exact_catalog.setdefault(identity,[]).append(entity)
    profile_conflict=False
    for identity in sorted(profile_attempts):
        choices=exact_profiles.get(identity,{})
        person=people.get(('dmm',identity))
        if not person:continue
        if len(choices)==1:
            name,proof=min(next(iter(choices.values())),key=lambda value:(value[0],json.dumps(value[1],sort_keys=True)))
            person['name']=name;person['nameProvenance']=proof.copy()
            add_name_variant(person,name,proof)
        else:
            profile_conflict=profile_conflict or len(choices)>1
            catalog=exact_catalog.get(identity,[])
            if catalog:
                chosen=min(catalog,key=lambda item:({'r18dev':0,'libredmm':1}.get(item.get('provider'),2),item.get('provider',''),item['name']))
                person['name']=bounded_text(chosen['name'],80)
            elif choices:person['name']=min(name for values in choices.values() for name,_ in values)
            person.pop('nameProvenance',None)
    cast=list(people.values())
    for person in cast:
        person['englishAvailable']=latin_text(person['name'])
        for variant in person['nameVariants']:variant['preferred']=variant['value']==person['name']
    return cast,bool(ambiguous) or profile_conflict


def cast_has_possible_name_collision(cast):
    """Flag likely alias/order duplicates without merging or suppressing credits."""
    def name_key(value):return re.sub(r'\s+','',unicodedata.normalize('NFKC',value)).casefold()
    direct_names={};parenthetical_aliases={};two_token_names={}
    for index,person in enumerate(cast):
        for value in [person.get('name'),*person.get('aliases',[])]:
            if not isinstance(value,str) or not value.strip():continue
            direct_names.setdefault(name_key(value),set()).add(index)
            match=re.fullmatch(r'(.+?)\s*\(([^()]+)\)',unicodedata.normalize('NFKC',value).strip())
            if match and match[2].strip():parenthetical_aliases.setdefault(name_key(match[2]),set()).add(index)
            parts=unicodedata.normalize('NFKC',value).strip().split()
            if len(parts)==2:
                two_token_names.setdefault(tuple(part.casefold() for part in parts),set()).add(index)
    if any(any(index not in owners for index in direct_names.get(key,set())) for key,owners in parenthetical_aliases.items()):return True
    for key,owners in two_token_names.items():
        reverse=tuple(reversed(key))
        if reverse!=key and any(index not in owners for index in two_token_names.get(reverse,set())):return True
    return False


def clean_cast_title(title, cast):
    """Remove full credited names; never infer first names or translate text."""
    if not isinstance(title,str):return '',[]
    cleaned=unicodedata.normalize('NFKC',title).strip();removed=[]
    names={name for person in cast for name in [person['name'],*person.get('originalNames',[]),*person.get('aliases',[])] if isinstance(name,str) and len(name.strip())>=3}
    for name in sorted(names,key=len,reverse=True):
        normalized=unicodedata.normalize('NFKC',name).strip()
        if latin_text(normalized) and len(normalized.split())<2:
            # A stage mononym can be a common word. Remove only a whole credit
            # at a separated edge or in its own brackets, never narrative text.
            escaped=re.escape(normalized)
            patterns=[r'(?i)^\s*'+escaped+r'\s*[-|/;:,]\s*',r'(?i)\s*[-|/;:,]\s*'+escaped+r'\s*$',r'(?i)[\[(]\s*'+escaped+r'\s*[\])]']
            count=0
            for pattern in patterns:
                cleaned,found=re.subn(pattern,' ',cleaned);count+=found
            if count:removed.append(name)
            continue
        escaped=r'\s+'.join(re.escape(part) for part in normalized.split())
        pattern=r'(?<!\w)'+escaped+r"(?:['\u2019]s)?(?!\w)" if latin_text(normalized) else re.escape(normalized)
        cleaned,count=re.subn(pattern,' ',cleaned,flags=re.I)
        if count:removed.append(name)
    if removed:
        cleaned=re.sub(r'[\[(]\s*[\])]', ' ',cleaned)
        cleaned=re.sub(r'\s*([|/;,])(?:\s*[|/;,])+\s*',' ',cleaned)
        cleaned=re.sub(r'\s+',' ',cleaned).strip(' \t\r\n-|/;,:()[]')
    return bounded_text(cleaned,1000),removed


_translation_cache={}
def metadata_text_candidates(code,hints):
    """Reuse exact saved plaintext/provenance, never request its source URL."""
    hosts={'libredmm':{'libredmm.com'},'r18dev':{'r18.dev'},'javtrailers':{'javtrailers.com'},'javdb':{'javdb.com'},'jav321':{'jav321.com','jp.jav321.com'},'javdatabase':{'javdatabase.com'},'javmost':{'javmost.ws','javmost.com'},'javguru':{'jav.guru'},'javlibrary':{'javlibrary.com'},'javbus':{'javbus.com'}}
    fields={'title':{'title','title_ja','title_jp','japaneseTitle','originalTitle'},'semanticDescription':{'semanticDescription','description','plot','synopsis','summary','story','introduction'},'caption':{'caption'}}
    if not isinstance(hints,list) or len(hints)>3:return []
    output=[];seen=set();size=0
    for hint in hints:
        try:
            field=hint['field'];text=hint['value'];provider=hint['provider']
            if field not in fields or hint.get('sourceField') not in fields[field] or field in seen or hint.get('language')!='ja' or str(hint.get('referenceCode','')).upper()!=code.upper():continue
            if not isinstance(text,str) or not text.strip() or len(text.encode('utf-16-le'))//2>1000 or source_text(text)!=text or not re.search(r'[\u3040-\u30ff\u3400-\u9fff]',text):continue
            if hashlib.sha256(text.encode('utf-8')).hexdigest()!=hint.get('sourceHash'):continue
            if field=='title' and re.search(r'\*{2,}|[\u25cf\u25a0]{2,}|\[(?:censored|redacted)\]',text,re.I):continue
            address=checked_url(hint['sourceUrl'])
            if address.hostname.removeprefix('www.') not in hosts.get(provider,set()) or address.port not in (None,443):continue
            date=datetime.fromisoformat(hint['fetchedAt'].replace('Z','+00:00'))
            if date.tzinfo is None or date>datetime.now(timezone.utc):continue
            if size+len(text.encode('utf-8'))>12000:continue
            proof={key:hint[key] for key in ['provider','referenceCode','sourceUrl','fetchedAt']}
            output.append({'provider':provider,'referenceCode':code,'patch':{'referenceCode':code},'provenance':{'referenceCode':proof,field:proof.copy()},'projectData':{'locale':'ja','savedTextRecovery':True,'original':{field:text},'textSources':[{**hint,'translationStatus':'not-declared'}]}})
            size+=len(text.encode('utf-8'));seen.add(field)
        except (ValueError,TypeError,KeyError,AttributeError):continue
    return output


def text_identity_protection(hints):
    patterns={'releaseindex':r'https://releaseindex\.app/performer/[a-z0-9-]+','wikidata':r'https://www\.wikidata\.org/wiki/Q[1-9][0-9]*','javdatabase':r'https://www\.javdatabase\.com/idols/[a-z0-9-]+/','javtrailers':r'https://javtrailers\.com/casts/[a-z0-9-]+'}
    output=[]
    for row in hints[:1024] if isinstance(hints,list) else []:
        try:
            if not isinstance(row,dict) or row.get('status')!='verified' or not latin_text(row.get('name')) or len(row['name'])>80 or not isinstance(row.get('originalName'),str) or not 0<len(row['originalName'])<=80:continue
            if not re.fullmatch(patterns.get(row.get('provider'),'(?!)'),row.get('sourceUrl','')):continue
            date=datetime.fromisoformat(row['fetchedAt'].replace('Z','+00:00'));age=(datetime.now(timezone.utc)-date).total_seconds()
            if not 0<=age<=86400:continue
            output.append({'name':row['name'],'originalNames':[row['originalName']],'aliases':[],'englishAvailable':True})
        except (ValueError,TypeError,KeyError):continue
    return output


class TranslationValidationError(ValueError):
    def __init__(self,reason):
        self.reason=reason if reason in {'placeholder_mismatch','non_English','empty','field_limit','input_limit'} else 'validation'
        super().__init__('TranslationValidationFailed:'+self.reason)


def synopsis_preview(text):
    """Fit a long synopsis without splitting a sentence or a UTF-16 character."""
    if len(text.encode('utf-16-le'))<=2000:return text
    prefix=bounded_text(text,998)
    ends=[match.end() for match in re.finditer(r"""[.!?]["')\]]*(?=\s)""",text) if match.end()<=len(prefix)]
    if not ends or ends[-1]<len(prefix)//2:raise TranslationValidationError('field_limit')
    return text[:ends[-1]]+' …'


def panel_title_preview(title):
    """Show a visibly shortened label without replacing the complete title evidence."""
    if len(title.encode('utf-16-le'))<=510:return title
    prefix=bounded_text(title,253)
    boundaries=[match.start() for match in re.finditer(r'\s+',title) if match.start()<=len(prefix)]
    if not boundaries or boundaries[-1]<len(prefix)//2:raise TranslationValidationError('field_limit')
    sentences=[end for end in boundaries if end>=len(prefix)//2 and title[end-1] in '.!?']
    end=(sentences or boundaries)[-1]
    return title[:end].rstrip(' ,:;-')+' …'


def kana_name_title(title,synopsis):
    # A short title also addressed by an honorific in this release's synopsis
    # can be romanized locally. This never identifies a credited performer.
    if not isinstance(synopsis,str) or not re.fullmatch(r'[ぁ-ん]{2,5}',title):return ''
    if not re.search(re.escape(title)+r'(?:さん|ちゃん|君)',synopsis):return ''
    syllables=dict(zip('あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわがぎぐげござじずぜぞだでどばびぶべぼぱぴぷぺぽ',
                       'a i u e o ka ki ku ke ko sa shi su se so ta chi tsu te to na ni nu ne no ha hi fu he ho ma mi mu me mo ya yu yo ra ri ru re ro wa ga gi gu ge go za ji zu ze zo da de do ba bi bu be bo pa pi pu pe po'.split(),strict=True))
    if not all(letter in syllables for letter in title):return ''
    return ''.join(syllables[letter] for letter in title).capitalize()


def translate_source_text(code,value,cast):
    source=source_text(value);protected=source;tokens={}
    for person in cast:
        if not person.get('englishAvailable'):continue
        for native in sorted(set([*person.get('originalNames',[]),*person.get('aliases',[])]),key=len,reverse=True):
            if not native or latin_text(native) or native not in protected:continue
            token='NFPROTECTEDNAME'+str(len(tokens)).zfill(4)
            protected=protected.replace(native,token);tokens[token]=person['name']
    source_hash=hashlib.sha256(source.encode('utf-8')).hexdigest();key=(code,source_hash,tuple(tokens.items()))
    if key in _translation_cache:return _translation_cache[key].copy()
    chunks=[];remaining=protected
    while remaining:
        end=0;size=0
        for char in remaining:
            count=len(char.encode('utf-8'))
            if size+count>450:break
            size+=count;end+=1
        if end<len(remaining):
            boundary=max(remaining.rfind(mark,0,end) for mark in ['。','！','？','. ','! ','? ',' '])
            if boundary>=end//2:end=boundary+1
            for match in re.finditer(r'NFPROTECTEDNAME\d{4}',remaining):
                if match.start()<end<match.end():end=match.start();break
        if end<=0:raise TranslationValidationError('input_limit')
        chunks.append(remaining[:end]);remaining=remaining[end:]
    if not chunks or len(chunks)>12:raise TranslationValidationError('input_limit')
    output=[];omitted_faces=[]
    for chunk in chunks:
        url='https://api.mymemory.translated.net/get?'+urllib.parse.urlencode({'q':chunk,'langpair':'ja|en'})
        data=public_html(url,allowed_hosts={'api.mymemory.translated.net'},as_json=True,timeout=8)
        if not isinstance(data,dict) or data.get('responseStatus')!=200 or data.get('quotaFinished'):raise ValueError('Translation service unavailable or limited')
        text=data.get('responseData',{}).get('translatedText')
        if not isinstance(text,str) or not text.strip():raise TranslationValidationError('empty')
        cleaned=source_text(text,4096)
        # The Greek omega in a Japanese emoticon is not untranslated prose.
        # Only omit this exact ornament if it also occurs in the source chunk.
        if '(/ω¥)' in unicodedata.normalize('NFKC',chunk):
            cleaned,count=re.subn(r'[(（]/ω[¥￥][)）]','',cleaned)
            if count:omitted_faces.append('(/ω¥)')
        if not latin_text(cleaned):raise TranslationValidationError('non_English')
        if len(cleaned.encode('utf-16-le'))>=8192:raise TranslationValidationError('field_limit')
        output.append(cleaned)
    english=' '.join(output)
    for token,name in tokens.items():
        if english.count(token)!=protected.count(token):raise TranslationValidationError('placeholder_mismatch')
        english=english.replace(token,name)
    if re.search(r'NFPROTECTEDNAME\d+',english):raise TranslationValidationError('placeholder_mismatch')
    if not latin_text(english):raise TranslationValidationError('non_English')
    result={'text':english,'engine':'mymemory','sourceHash':source_hash,'sourceLanguage':'ja','targetLanguage':'en',
            'sourceUrl':'https://api.mymemory.translated.net/get','fetchedAt':datetime.now(timezone.utc).isoformat().replace('+00:00','Z'),'reviewed':False}
    if omitted_faces:result['omittedEmoticons']=omitted_faces
    if len(_translation_cache)>=128:_translation_cache.pop(next(iter(_translation_cache)))
    _translation_cache[key]=result.copy();return result


def non_content_tag_reason(value):
    """Conservative whole-label policy; never classify by substring."""
    if not isinstance(value,str):return None
    key=re.sub(r'[\s\-_.・]+','',unicodedata.normalize('NFKC',value).casefold()).strip()
    formats={'ltxcrack','ltx\u7834\u89e3','4k','8k','hd','uhd','fhd','fullhd','fullhighdefinition','hidef','highdefinition','ultrahd','ultrahighdefinition','1080p','2160p','dvd','bluray','bd','dod','bod','discondemand','blurayondemand','ハイビジョン','フルハイビジョン','高画質','超高画質','ブルーレイ','ディスクオンデマンド','dvd版','bluray版','ブルーレイ版','4k配信','4k対応','hd配信'}
    retail={'exclusivedistribution','exclusive配信','独占配信','単独配信','配信限定','限定配信','先行配信','期間限定配信','downloadonly','downloadexclusive','digitalexclusive','digitaldownload','downloadsale','dvdondemand','サンプル','サンプル動画','sample','samplevideo','trailer','preview','予告編','特典','特典映像','bonusvideo','bonusdisc','bonusdvd','bonusbundle','bundleset','dvdset','dvdセット','セット商品','セット販売'}
    if key in formats or re.fullmatch(r'(?:(?:\d{2,4})?年代|(?:19|20)\d{2}s)\((?:dod|bod)\)',key):return 'technical_format'
    if key in retail:return 'retail_or_preview'
    return None


def _release_target(code, identity):
    if not isinstance(identity,dict) or identity.get('provider') not in {'r18dev','libredmm'}:
        raise ValueError('Invalid target release identity')
    fields={'provider','referenceCode','contentId','sourceUrl','fetchedAt'}
    if set(identity)!=fields|({'productUrl'} if identity['provider']=='libredmm' else set()):raise ValueError('Invalid target release identity')
    project={'contentId':identity['contentId']}
    if identity['provider']=='libredmm':
        if _release_product_cid(identity['productUrl'])!=identity['contentId']:raise ValueError('Invalid target product identity')
        project['preferredProduct']={'contentId':identity['contentId'],'sourceUrl':identity['productUrl']}
    candidate={'provider':identity['provider'],'referenceCode':identity['referenceCode'],'projectData':project,
               'provenance':{'referenceCode':{key:identity[key] for key in fields if key!='contentId'}}}
    _avdanyu_verified_content_id(str(code).upper(),candidate)
    return identity.copy()


def _release_product_cid(value):
    try:
        url=_avdanyu_https_url(value,{'www.dmm.co.jp','video.dmm.co.jp'})
        if not ((url.hostname=='video.dmm.co.jp' and url.path=='/av/content/') or
                (url.hostname=='www.dmm.co.jp' and re.fullmatch(r'/(?:digital/(?:videoa|videoc|videovr)|mono/dvd)/-/detail/=/cid=[A-Za-z0-9_-]+/?',url.path))):return None
        ids=[v for k,values in urllib.parse.parse_qs(url.query,keep_blank_values=True).items() if k in {'id','cid'} for v in values]
        ids+=re.findall(r'/(?:cid|id)=([^/]+)(?:/|$)',urllib.parse.unquote(url.path))
        return ids[0] if len(ids)==1 and re.fullmatch(r'[A-Za-z0-9_-]{1,120}',ids[0]) else None
    except (ValueError,TypeError):return None


def _release_facts(code,candidate):
    data=candidate.get('projectData') or {};provider=candidate.get('provider');proof=candidate.get('provenance',{}).get('referenceCode',{})
    facts={'sourceUrl':proof.get('sourceUrl'),'makers':[]};authority=None
    try:
        cid=_avdanyu_verified_content_id(str(code).upper(),candidate)
        facts['contentId']=cid;facts['contentIdVerified']=True;authority={**proof,'contentId':cid}
    except (ValueError,TypeError,KeyError):
        cid=data.get('contentId');source=proof.get('sourceUrl','')
        if isinstance(cid,str) and re.fullmatch(r'[A-Za-z0-9_-]{1,120}',cid) and proof.get('provider')==provider and str(proof.get('referenceCode','')).upper()==str(code).upper():
            try:
                fetched=datetime.fromisoformat(proof['fetchedAt'].replace('Z','+00:00'))
                if fetched.tzinfo is None or fetched>datetime.now(timezone.utc):raise ValueError('Invalid product provenance date')
                address=urllib.parse.urlsplit(source)
                trusted=address.scheme=='https' and not address.username and not address.password and not address.port and not address.fragment
                if trusted and ((provider=='javtrailers' and address.hostname in {'javtrailers.com','www.javtrailers.com'} and address.path=='/video/'+cid and not address.query)
                    or (provider=='javdatabase' and address.hostname in {'javdatabase.com','www.javdatabase.com'} and address.path=='/movies/'+str(code).lower()+'/' and not address.query)
                    or (provider=='avchecker' and address.hostname in {'av-checker.com','www.av-checker.com'} and _release_product_cid(data.get('preferredProduct',{}).get('sourceUrl'))==cid)):
                    facts['contentId']=cid;facts['contentIdVerified']=provider!='javdatabase'
                if provider=='avdanyu' and data.get('identityProof',{}).get('provider')=='r18dev':
                    origin=data['identityProof']['sourceUrl']
                    if _avdanyu_https_url(origin,{'r18.dev','www.r18.dev'}).path=='/videos/vod/movies/detail/-/combined='+cid+'/json' and not urllib.parse.urlsplit(origin).query:
                        facts['contentId']=cid;facts['contentIdVerified']=True
            except (ValueError,TypeError,KeyError,AttributeError):pass
    date=data.get('releaseDate')
    if isinstance(date,str) and re.fullmatch(r'\d{4}-\d{2}-\d{2}(?:T.*)?',date):
        try:datetime.strptime(date[:10],'%Y-%m-%d');facts['releaseDate']=date[:10]
        except ValueError:pass
    values=[candidate.get('patch',{}).get('studio'),data.get('original',{}).get('studio')]
    for entity in data.get('entities',[]):
        if entity.get('kind')=='studio':values.extend([entity.get('name'),entity.get('originalName'),*entity.get('aliases',[])])
    facts['makers']=list(dict.fromkeys(value.strip() for value in values if isinstance(value,str) and value.strip()))
    return facts,authority


def _release_disagreements(left,right):
    reasons=[]
    if left.get('contentId') and right.get('contentId'):
        if left['contentId']==right['contentId']:
            if left.get('contentIdVerified') and right.get('contentIdVerified'):return []
        else:reasons.append('contentId')
    if left.get('releaseDate') and right.get('releaseDate'):
        gap=abs((datetime.strptime(left['releaseDate'],'%Y-%m-%d')-datetime.strptime(right['releaseDate'],'%Y-%m-%d')).days)
        if gap>=730:reasons.append('releaseDate')
    def makers(values):
        result={}
        for value in values:
            script='native' if re.search(r'[\u3040-\u30ff\u3400-\u9fff]',value) else 'latin' if re.search(r'[A-Za-z]',value) else None
            key=''.join(c for c in unicodedata.normalize('NFKC',value).casefold() if c.isalnum())
            if script and key:result.setdefault(script,set()).add(key)
        return result
    lm,rm=makers(left.get('makers',[])),makers(right.get('makers',[]))
    if not any(lm[script]&rm[script] for script in lm.keys()&rm.keys()) and any(lm[script].isdisjoint(rm[script]) for script in lm.keys()&rm.keys()):reasons.append('maker')
    return reasons


def release_cohort(code,candidates,content_identity=None,*,require_fresh_anchor=False):
    """DVD codes are not product IDs; keep incompatible release evidence apart."""
    target=_release_target(code,content_identity) if content_identity is not None else None
    records=[(candidate,*_release_facts(code,candidate)) for candidate in candidates]
    authoritative=[(candidate,facts,proof) for candidate,facts,proof in records if proof]
    anchor=next((proof for candidate,facts,proof in authoritative if (not target or facts['contentId']==target['contentId']) and candidate['provider']=='r18dev'),None)
    anchor=anchor or next((proof for _,facts,proof in authoritative if not target or facts['contentId']==target['contentId']),None)
    trusted=target or anchor
    strong_identities={facts['contentId'] for _,facts,_ in records if facts.get('contentIdVerified')}
    ambiguous=not target and len(strong_identities)>1
    reasons_by_index={}
    if trusted:
        matching=[facts for _,facts,_ in records if facts.get('contentIdVerified') and facts.get('contentId')==trusted['contentId']]
        anchor_facts={'contentId':trusted['contentId'],'contentIdVerified':True,'makers':list(dict.fromkeys(maker for facts in matching for maker in facts['makers']))}
        dates={facts['releaseDate'] for facts in matching if facts.get('releaseDate')}
        # Reissue dates belonging to the exact same product are not conflicts.
        for index,(candidate,facts,proof) in enumerate(records):
            if facts.get('contentIdVerified') and facts.get('contentId')==trusted['contentId']:continue
            comparisons=[_release_disagreements({**anchor_facts,**({'releaseDate':date} if date else {})},facts) for date in dates or {None}]
            reasons=min(comparisons,key=len)
            if target and proof and facts.get('contentId')!=target['contentId']:reasons=list(dict.fromkeys(['authoritative_identity_conflict',*reasons]))
            if target and facts.get('contentIdVerified') and facts.get('contentId')!=target['contentId']:reasons=list(dict.fromkeys(['verified_product_conflict',*reasons]))
            if len(reasons)>=2 or 'authoritative_identity_conflict' in reasons or 'verified_product_conflict' in reasons:reasons_by_index[index]=reasons
        if reasons_by_index and not target:ambiguous=True
    else:
        for index,(_,facts,_) in enumerate(records):
            for other_index,(_,other,_) in enumerate(records[index+1:],index+1):
                reasons=_release_disagreements(facts,other)
                if len(reasons)>=2:
                    ambiguous=True
                    for key in [index,other_index]:reasons_by_index[key]=list(dict.fromkeys([*reasons_by_index.get(key,[]),*reasons]))
    if ambiguous:
        reasons_by_index={index:list(dict.fromkeys([*reasons_by_index.get(index,[]),*(['verified_product_conflict'] if len(strong_identities)>1 else []),'ambiguous_release_identity'])) for index in range(len(records))}
    fresh=any(proof and target and facts.get('contentId')==target['contentId'] for _,facts,proof in authoritative)
    if require_fresh_anchor and not fresh and reasons_by_index:
        reasons_by_index={index:reasons_by_index.get(index,['target_anchor_unverified']) for index in range(len(records))}
    conflicts=[{'provider':candidate.get('provider'),'reasons':reasons_by_index[index],'facts':facts,'candidate':candidate} for index,(candidate,facts,_) in enumerate(records) if index in reasons_by_index]
    accepted=[candidate for index,(candidate,_,_) in enumerate(records) if index not in reasons_by_index]
    unavailable=require_fresh_anchor and not fresh and not conflicts
    if require_fresh_anchor and not fresh:accepted=[]
    status='ambiguous' if ambiguous or require_fresh_anchor and not fresh and conflicts else 'unavailable' if unavailable else 'verified' if trusted else 'unanchored'
    return {'candidates':accepted,'evidence':{'status':status,**({'anchor':anchor} if anchor and (not ambiguous or target) else {}),**({'target':target} if target else {}),'conflicts':conflicts}}


def english_metadata(code,candidates,source_title=None,*,translate_missing=False,protected_cast=None,content_identity=None,cohort=None):
    cohort=cohort or release_cohort(code,candidates,content_identity)
    candidates=cohort['candidates'];cohort_evidence=cohort['evidence']
    patch={};provenance={};entities={};original={};originals={};provider_data={};extras={};extra_proof={};untranslated=set();translated=set();notes=[];partial_lists=set()
    extras['releaseCohortPolicyVersion']=1;extras['releaseCohort']=cohort_evidence
    if cohort_evidence['status']=='ambiguous':
        extras['release_identity_conflict']=True
        notes.append('Incompatible releases share this reference code. Source evidence requires review before synchronization.')
    if not candidates:
        proof=next((row['candidate'].get('provenance',{}).get('referenceCode') for row in cohort_evidence['conflicts'] if row['candidate'].get('provenance',{}).get('referenceCode')),None)
        if proof:patch['referenceCode']=str(code).upper();provenance['referenceCode']=proof
    title_candidates=[]
    profile_names={};profile_candidates={};profile_lookups=[];max_cast_count=0;credited_identities={}
    for candidate in candidates:
        for entity in candidate.get('projectData',{}).get('entities',[]):
            if entity.get('kind')=='performer':
                native=entity.get('originalName') or entity.get('name')
                if isinstance(native,str):credited_identities.setdefault((entity.get('provider'),native),set()).add(entity.get('sourceId'))
        for lookup in candidate.get('projectData',{}).get('performerLookups',[]):
            profile_lookups.append(lookup)
            if lookup.get('provider') in {'javtrailers','javdatabase','releaseindex','wikidata'} and lookup.get('status')=='verified' and latin_text(lookup.get('name')) and isinstance(lookup.get('originalName'),str):
                profile_candidates.setdefault(lookup['originalName'],set()).add((lookup.get('sourceId'),lookup['name']))
    ambiguous_profiles={native for native,values in profile_candidates.items() if len({value[1] for value in values})!=1}
    ambiguous_profiles.update(native for (_,native),ids in credited_identities.items() if len(ids)>1)
    profile_names={native:next(iter(values))[1] for native,values in profile_candidates.items() if len({value[1] for value in values})==1 and native not in ambiguous_profiles}
    for candidate in candidates:
        if str(candidate.get('referenceCode','')).upper()!=code.upper():
            raise ValueError('The provider returned a different reference code')
        data=candidate.get('projectData') or {};raw=candidate.get('patch') or {}
        provider_data[candidate['provider']]={k:v for k,v in data.items() if k not in {'entities','original'}}
        for row in data.get('unidentifiedCastCredits',[]):
            if row not in extras.setdefault('unidentifiedCastCredits',[]):extras['unidentifiedCastCredits'].append(row)
            if len(extras['unidentifiedCastCredits'])>1024:raise ValueError('Credit limit exceeded')
        for key in ['releaseDate','durationMinutes','duration','director','series','label','contentId']:
            value=data.get(key)
            if value is None or value=='':continue
            if key not in extras or key in {'director','series','label'} and not latin_text(extras[key]) and latin_text(value):
                extras[key]=value
                proof=data.get('fieldProvenance',{}).get(key) or candidate.get('provenance',{}).get('referenceCode')
                if proof:extra_proof[key]=proof
        source_original=data.get('original') or {k:raw.get(k,[] if k in {'performers','tags','categories'} else '') for k in ['title','studio','performers','tags','categories']}
        originals[candidate['provider']]=source_original
        max_cast_count=max(max_cast_count,len(source_original.get('performers',[])))
        for key,value in source_original.items():
            if key=='performers' and isinstance(value,list):original[key]=list(dict.fromkeys([*original.get(key,[]),*value]))[:1024]
            elif value and (not original.get(key) or key=='title' and physical_edition_title(original[key]) and not physical_edition_title(value)):original[key]=value
        for entry in data.get('entities',[]):
            key=(entry['kind'],entry['provider'],entry['sourceId'])
            entities.setdefault(key,entry)
        for field,value in raw.items():
            is_list=field in {'performers','tags','categories','contentType'}
            if (field!='performers' and field in patch and (not is_list or field not in partial_lists) and field not in untranslated) or field not in candidate.get('provenance',{}):continue
            complete=True
            if field=='referenceCode':new=code.upper()
            elif field=='title':
                if data.get('englishTitleUsable',data.get('englishTitleVerified')) is False:continue
                if isinstance(value,str):title_candidates.append((candidate,value))
                continue
            elif field=='studio':
                new=english_studio_name(value)
                complete=bool(new)
                if not complete:continue
            elif is_list:
                if not isinstance(value,list):continue
                if field=='tags':value=[v for v in value if not non_content_tag_reason(v)]
                new=list(dict.fromkeys(bounded_text((profile_names.get(v) if isinstance(v,str) and field=='performers' else None) or english_alias(v) or (v if field=='performers' else ''),80) for v in value if english_alias(v) or field=='performers' and isinstance(v,str) and v.strip()))[:128 if field=='performers' else 24]
                source_items=source_original.get(field)
                if field=='tags' and isinstance(source_items,list):source_items=[v for v in source_items if not non_content_tag_reason(v)]
                expected_count=len(source_items) if isinstance(source_items,list) else len(value)
                complete=len(new)>=expected_count and len(new)>=len(value) and all(latin_text(v) for v in new)
                if field=='performers' and field in patch and len(new)<len(patch[field]):continue
                if field in patch and not complete:
                    if field!='performers':continue
                    previous_english=sum(map(latin_text,patch[field]));next_english=sum(map(latin_text,new))
                    if next_english<previous_english or len(new)==len(patch[field]) and next_english<=previous_english:continue
            elif field in {'semanticDescription','caption'}:
                new=source_text(value)
                if not latin_text(new):continue
            else:continue
            if new:
                patch[field]=new;provenance[field]=candidate['provenance'][field]
                if is_list:
                    if complete:partial_lists.discard(field)
                    else:partial_lists.add(field)
                if complete:untranslated.discard(field)
                else:untranslated.add(field)
                translated.discard(field)
                if source_original.get(field) and source_original[field]!=new:translated.add(field)
    for field,value in original.items():
        if value and field not in patch:untranslated.add(field)
    untranslated.update(partial_lists)
    if len(patch.get('performers',[]))<max_cast_count:
        untranslated.add('performers');partial_lists.add('performers')
    if ambiguous_profiles:
        untranslated.add('performers');partial_lists.add('performers')
        notes.append('Some performer profiles share an original name. Cross-provider names remain unchanged pending identity review.')
    for identity,entity in list(entities.items()):
        name=profile_names.get(entity.get('originalName') or entity.get('name')) if entity.get('kind')=='performer' else None
        if name:
            lookup=next(item for item in profile_lookups if item.get('status')=='verified' and item.get('originalName')==(entity.get('originalName') or entity.get('name')) and item.get('name')==name)
            proof={key:lookup[key] for key in ['provider','sourceId','sourceUrl','fetchedAt'] if key in lookup}
            entities[identity]={**entity,'name':name,'nameProvenance':proof,'identityEvidence':'profile',
                                'aliases':list(dict.fromkeys([*entity.get('aliases',[]),entity['name'],entity.get('originalName',''),*lookup.get('aliases',[])]))[:80]}
    cast,cast_ambiguous=complete_cast(candidates,entities,ambiguous_profiles)
    possible_name_collision=cast_has_possible_name_collision(cast)
    if possible_name_collision:
        notes.append('Some credited names have a possible alias or name-order collision. Their credits remain separate until exact identity review.')
    if any(person.get('identityVerified') for person in cast):
        unmatched=[person for person in cast if not person.get('identityVerified')]
        if unmatched:
            # A release page can authoritatively credit a person even when no
            # cross-site performer profile has been verified. Keep those names
            # in the exact-release cast and panel patch; identity review must
            # not erase a credited native-language name.
            extras['unresolvedCastCredits']=unmatched
            notes.append('Some exact-release credits have no verified cross-site performer identity; their source-backed names remain included pending identity review.')
    if cast:
        extras['cast']=cast
        extras['castSummary']={'count':len(cast),'englishNames':sum(person['englishAvailable'] for person in cast),'needsIdentityReview':cast_ambiguous or possible_name_collision or bool(extras.get('unresolvedCastCredits')) or bool(extras.get('unidentifiedCastCredits'))}
        if len(cast)<=128 and not cast_ambiguous:
            patch['performers']=[person['name'] for person in cast]
            contributor=max((candidate for candidate in candidates if candidate.get('provenance',{}).get('performers')),key=lambda item:len(item.get('patch',{}).get('performers',[])),default=None)
            if contributor:provenance['performers']=contributor['provenance']['performers']
            if all(person['englishAvailable'] for person in cast):untranslated.discard('performers');partial_lists.discard('performers')
            else:untranslated.add('performers');partial_lists.add('performers')
        else:
            patch.pop('performers',None);provenance.pop('performers',None);untranslated.add('performers')
            notes.append('Full cast credits are retained. Review cast identity or the panel performer limit before synchronization.')
    machine_titles={source_text(item.get('value')).casefold() for candidate in candidates for item in candidate.get('projectData',{}).get('textSources',[]) if isinstance(item,dict) and item.get('field')=='title' and item.get('translationStatus')=='declared-machine'}
    title_candidates.sort(key=lambda item:2 if item[0].get('projectData',{}).get('titleTranslationStatus')=='declared-machine' else 0 if item[0].get('projectData',{}).get('englishTitleVerified') is True else 1)
    long_titles=[]
    for candidate,source in title_candidates:
        title,removed=clean_cast_title(source,cast)
        if not latin_text(title) or title.upper()==code.upper() or physical_edition_title(source) or re.search(r'\*{2,}|[\u25cf\u25a0]{2,}|\[(?:censored|redacted)\]',title,re.I):continue
        if len(title.encode('utf-16-le'))//2>255:
            long_titles.append((candidate,source,title,removed))
            continue
        patch['title']=title;provenance['title']=candidate['provenance']['title'];untranslated.discard('title')
        if removed:extras['titleCleanup']={'originalTitle':source,'removedNames':removed,'method':'verified-cast-names'}
        title_source=candidate.get('projectData',{})
        extras['englishTitleSource']=title_source.get('englishTitleSource','provider-english')
        extras['titleTranslationStatus']=title_source.get('titleTranslationStatus','declared-non-machine' if title_source.get('englishTitleVerified') is True else 'not-declared')
        break
    if translate_missing:
        if not patch.get('title'):
            for candidate,source,title,removed in long_titles:
                try:preview=panel_title_preview(title)
                except TranslationValidationError:continue
                patch['title']=preview;provenance['title']=candidate['provenance']['title'];untranslated.discard('title')
                extras['titleDisplay']={'method':'panel-preview','fullTitle':title,'maxLength':255}
                data=candidate.get('projectData',{})
                extras['englishTitleSource']=data.get('englishTitleSource','provider-english')
                extras['titleTranslationStatus']=data.get('titleTranslationStatus','not-declared')
                if removed:extras['titleCleanup']={'originalTitle':source,'removedNames':removed,'method':'verified-cast-names'}
                notes.append('The panel shows a shortened title. The full English title is saved for review.')
                break
        for field in ['title','semanticDescription','caption']:
            native=original.get(field)
            if patch.get(field) or not isinstance(native,str) or not native.strip() or latin_text(native):continue
            if field=='title' and physical_edition_title(native):continue
            owner=next((candidate for candidate in candidates if candidate.get('projectData',{}).get('original',{}).get(field)==native),None)
            if not owner:continue
            proof=owner.get('provenance',{}).get(field) or owner.get('provenance',{}).get('referenceCode')
            if not proof:continue
            if field=='title':
                romanized=kana_name_title(native,owner.get('projectData',{}).get('original',{}).get('semanticDescription'))
                if romanized:
                    patch[field]=romanized;provenance[field]=proof;translated.add(field);untranslated.discard(field)
                    extras['englishTitleSource']='kana-romanization';extras['titleTranslationStatus']='kana-romanized'
                    notes.append('The title is romanized from Japanese kana. It is not a performer credit.')
                    continue
            try:
                try:translation=translate_source_text(code,native,cast+(protected_cast or []))
                except TranslationValidationError as error:
                    # One in-request retry for an invalid synopsis. Never retry quota failures.
                    if field!='semanticDescription' or error.reason!='non_English':raise
                    translation=translate_source_text(code,native,cast+(protected_cast or []))
                display=synopsis_preview(translation['text']) if field=='semanticDescription' else panel_title_preview(translation['text']) if field=='title' else translation['text']
                if len(display.encode('utf-16-le'))//2>(255 if field=='title' else 1000):raise TranslationValidationError('field_limit')
                if display!=translation['text']:
                    translation={**translation,'panelPreview':display}
                    if field=='title':
                        extras['titleDisplay']={'method':'panel-preview','fullTitle':translation['text'],'maxLength':255}
                        notes.append('The panel shows a shortened title. The full English title is saved for review.')
                    else:notes.append('The English synopsis exceeds the panel limit. Flow keeps the full translation and sends a sentence preview when the description is empty.')
                if field=='title':
                    extras['englishTitleSource']='machine-translation';extras['titleTranslationStatus']='machine-translated'
                patch[field]=display;provenance[field]=proof;translated.add(field);untranslated.discard(field)
                extras.setdefault('translations',{})[field]=translation
            except Exception as error:
                extras.setdefault('translationPending',[]).append(field)
                reason=('HTTP '+str(error.code)) if isinstance(error,urllib.error.HTTPError) else type(error).__name__
                if isinstance(error,TranslationValidationError):reason='TranslationValidationFailed:'+error.reason
                elif isinstance(error,ValueError):reason='TranslationServiceUnavailable' if str(error)=='Translation service unavailable or limited' else 'TranslationValidationFailed'
                extras.setdefault('translationErrors',[]).append({'field':field,'error':reason})
                notes.append('English '+field+' is pending; the translation service was unavailable, limited, or could not preserve the source safely.')
    # Text fields use English output when available. Performer lists retain
    # every exact-release credit in its source spelling when no verified
    # English profile exists, so named cast members are never dropped.
    if patch.get('studio') and not latin_text(patch['studio']):patch.pop('studio',None);provenance.pop('studio',None);untranslated.add('studio')
    if patch.get('performers'):
        if any(not latin_text(name) for name in patch['performers']):untranslated.add('performers')
    if 'title' not in patch:
        untranslated.add('title');notes.append('English title unavailable')
        notes.append('A verified English provider title is unavailable. Media Panel retains the original source video title.')
    if profile_lookups:extras['performerLookups']=profile_lookups[:4096]
    for field in ['director','series','label']:
        if extras.get(field):
            if latin_text(extras[field]):untranslated.discard(field)
            else:untranslated.add(field);original.setdefault(field,extras.pop(field))
    all_tags={};tag_sources={};excluded_tags=[]
    tag_owner=next((candidate for candidate in candidates if candidate['provider']==provenance.get('tags',{}).get('provider')),None)
    canonical_tags=(tag_owner or {}).get('projectData',{}).get('original',{}).get('tags')
    for candidate in candidates:
        proof=candidate.get('provenance',{}).get('tags')
        if not proof:continue
        originals_for_tags=candidate.get('projectData',{}).get('original',{}).get('tags',[])
        for value in [*(originals_for_tags if isinstance(originals_for_tags,list) else []),*candidate.get('patch',{}).get('tags',[])]:
            reason=non_content_tag_reason(value)
            if reason:
                entry={'value':value,'reason':reason,'provenance':proof}
                if entry not in excluded_tags:excluded_tags.append(entry)
        if canonical_tags and candidate is not tag_owner and candidate.get('projectData',{}).get('original',{}).get('tags')==canonical_tags:continue
        for value in candidate.get('patch',{}).get('tags',[]):
            if not isinstance(value,str):continue
            if non_content_tag_reason(value):continue
            name=bounded_text(english_alias(value) or value.strip(),80)
            if non_content_tag_reason(name):
                entry={'value':value,'normalizedValue':name,'reason':non_content_tag_reason(name),'provenance':proof}
                if entry not in excluded_tags:excluded_tags.append(entry)
                continue
            if not latin_text(name):continue
            key=unicodedata.normalize('NFKC',name).casefold()
            all_tags.setdefault(key,name)
            if proof not in tag_sources.setdefault(name,[]):tag_sources[name].append(proof)
    if all_tags:
        extras['genres']=list(all_tags.values());extras['tagSources']=tag_sources
        patch['tags']=list(all_tags.values())[:24]
        if len(all_tags)>24:extras['unsyncedTags']=list(all_tags.values())[24:];notes.append('Some source tags exceed the panel tag limit and remain in the source metadata.')
    elif excluded_tags:
        patch['tags']=[]
    if excluded_tags:extras['excludedTags']=excluded_tags
    patch.pop('categories',None);provenance.pop('categories',None);untranslated.discard('categories');translated.discard('categories');partial_lists.discard('categories')
    fields=['title','performers','studio','tags','releaseDate','durationMinutes','director','series','label',*[field for field in ['semanticDescription','caption'] if patch.get(field) or original.get(field)]]
    missing=[];available=[];english=[];partial=[]
    for field in fields:
        value=patch.get(field) if field in {'title','performers','studio','tags','semanticDescription','caption'} else extras.get(field)
        present=bool(value)
        if present:available.append(field)
        else:missing.append(field)
        if not present:continue
        values=value if isinstance(value,list) else [value]
        if field not in untranslated and (field in {'releaseDate','durationMinutes'} or all(latin_text(v) for v in values)):english.append(field)
        else:partial.append(field)
    original_title=str(original.get('title') or '')
    if physical_edition_title(original_title):
        notes.append('The provider title may describe a physical edition. Review the release identity.')
    text=' '.join(str(v) for v in original.values())
    language='mixed' if re.search(r'[\u3040-\u30ff\u3400-\u9fff]',text) and re.search(r'[A-Za-z]{3}',text) else 'ja' if re.search(r'[\u3040-\u30ff]',text) else 'zh' if re.search(r'[\u3400-\u9fff]',text) else 'en'
    text_sources=[]
    for candidate in candidates:
        data=candidate.get('projectData',{});raw=candidate.get('patch',{});native=data.get('original',{})
        explicit=data.get('textSources',[])
        text_sources.extend(explicit if isinstance(explicit,list) else [])
        for field in ['title','semanticDescription','caption']:
            proof=candidate.get('provenance',{}).get(field) or candidate.get('provenance',{}).get('referenceCode')
            if not proof:continue
            for value,locale in [(raw.get(field),'en'),(native.get(field),'ja' if data.get('locale')=='ja' else 'original')]:
                if not isinstance(value,str) or not value.strip():continue
                if locale=='en' and (not latin_text(value) or field=='title' and data.get('englishTitleUsable',data.get('englishTitleVerified')) is False):continue
                record={'field':field,'language':locale,'value':source_text(value),'sourceField':field,
                        'translationStatus':data.get('titleTranslationStatus','not-declared') if field=='title' else 'not-declared',**proof}
                if field=='title' and record['value'].casefold() in machine_titles:record['translationStatus']='matches-declared-machine'
                if not any(item.get('field')==field and item.get('value')==record['value'] and item.get('provider')==record['provider'] for item in text_sources):text_sources.append(record)
    if extras.get('titleTranslationStatus')=='kana-romanized':
        text_sources.append({'field':'title','language':'en','value':patch['title'],'sourceField':'title','translationStatus':'kana-romanized',**provenance['title']})
    extras['textSources']=text_sources[:60]
    for field,translation in extras.get('translations',{}).items():
        text_sources.append({'field':field,'language':'en','value':translation['text'],'sourceField':field,'translationStatus':'machine-translated',
                            'translationEngine':translation['engine'],**provenance[field]})
    extras['textSources']=text_sources[:60]
    extras['textAvailability']={field:{'english':any(item['field']==field and item['language']=='en' for item in text_sources),
                                      'original':any(item['field']==field and item['language'] in {'ja','original'} for item in text_sources),
                                      'selectedForSync':field in patch} for field in ['title','semanticDescription','caption']}
    presentation={'language':'en','formatVersion':7,'originalLanguage':language,'original':original,
                  'untranslatedFields':sorted(untranslated),'translatedFields':sorted(translated),'notes':notes}
    # Full verified alias evidence remains in cast/profile audit records. The
    # normalized Library entity contract permits thirty indexed aliases.
    indexed_entities=sorted(({**entity,'aliases':entity.get('aliases',[])[:30]} for entity in entities.values()),key=lambda entity:entity['kind']!='performer')
    if len(indexed_entities)>1024:notes.append('Some non-cast provider entities exceeded the index limit. All source records remain available.')
    return {'provider':'multi-source','referenceCode':code.upper(),'patch':patch,'provenance':provenance,
            'projectData':{**extras,'tagPolicyVersion':1,**({'sourceTitle':bounded_text(source_title,255)} if isinstance(source_title,str) and source_title.strip() else {}),'fieldProvenance':extra_proof,'original':original,'originals':originals,'providerData':provider_data,'presentation':presentation,'entities':indexed_entities[:1024],
                           'completeness':{'availableFields':available,'missingFields':missing,'englishFields':english,'partialEnglishFields':partial}}}


class RemoteError(Exception):
    def __init__(self, status, code='request_failed', message='Remote request failed', *, flow=False, html_denial=False, operation=None):
        super().__init__(message)
        self.status, self.code = status, code
        self.flow = flow
        self.html_denial = html_denial
        self.operation = operation

class StopWork(Exception):
    pass

_phase = ContextVar('flow_worker_phase', default='starting worker')
_FLOW_DIAGNOSTICS = {
    'The worker credential expired or was revoked.': 'The worker credential expired or was revoked. Reconnect or sync the worker in Flow.',
    'This worker is disabled or not provisioned.': 'This worker is disabled or not provisioned. Enable and sync it in Flow.',
    'GitHub could not verify this runner identity.': 'Flow could not verify the GitHub runner identity. Check that the workflow has id-token write permission.',
    'This workflow or repository is not authorized for the account.': 'The workflow identity does not match the connected account. Sync its worker repository in Flow.',
    'Only a current Flow dispatch can claim work.': 'This run is not a current Flow dispatch. Start the worker from Flow.',
    'Worker capacity changed.': 'Worker capacity changed. Check the pool in Flow and retry.',
    'Missing Flow server configuration.': 'Flow is missing server configuration. Check its server environment variables.',
    'The operation could not be completed. Retry after checking the connection.': 'Flow could not complete the request. Check its server logs and database connection.',
}


def provider_warning(provider, code, error):
    safe_provider=provider if provider in METADATA_PROVIDERS else 'provider'
    safe_code=code.upper() if isinstance(code,str) and re.fullmatch(r'[A-Za-z0-9_-]{2,80}',code) else 'unknown'
    detail='HTTP '+str(error.code) if isinstance(error,urllib.error.HTTPError) else type(error).__name__
    print('Flow metadata provider warning provider='+safe_provider+' reference='+safe_code+' '+detail+'; checking other sources.',file=sys.stderr,flush=True)


def metadata_summary(code, candidates, receipt):
    safe_code=code.upper() if isinstance(code,str) and re.fullmatch(r'[A-Za-z0-9_-]{2,80}',code) else 'unknown'
    current=candidates[0] if len(candidates)==1 else {}
    allowed={'title','performers','studio','tags','releaseDate','durationMinutes','director','series','label','referenceCode','caption','semanticDescription'}
    data=current.get('projectData',{})
    fields=sorted(({key for key in current.get('patch',{}) if key in allowed})|{key for key in allowed if data.get(key)})
    evidence=[*current.get('provenance',{}).values(),*data.get('fieldProvenance',{}).values(),
              *(value for value in data.get('performerLookups',[]) if isinstance(value,dict) and value.get('status')=='verified'),
              *(value.get('nameProvenance') for value in data.get('entities',[]) if isinstance(value,dict))]
    providers=sorted({source.get('provider') for source in evidence if isinstance(source,dict) and source.get('provider') in METADATA_PROVIDERS})
    missing=[str(field) for field in data.get('completeness',{}).get('missingFields',[]) if field in allowed]
    missing_english=[str(field) for field in data.get('presentation',{}).get('untranslatedFields',[]) if field in allowed]
    state='approved' if isinstance(receipt,dict) and receipt.get('autoApproved') is True else 'review' if candidates else 'unavailable'
    print('Flow metadata lookup reference='+safe_code+' result='+state+' providers='+(','.join(providers) or 'none')+' fields='+(','.join(fields) or 'none')+
          ' missingEnglish='+(','.join(missing_english) or 'none')+' missingFields='+(','.join(missing) or 'none'),file=sys.stderr,flush=True)


def report_failure(error, *, phase=None):
    """Only static phases and trusted canned details are safe in public Actions logs."""
    detail = type(error).__name__
    curl_code=_curl_request_code(error)
    if curl_code is not None:detail+=' (curl '+str(curl_code)+')'
    if isinstance(error, (RemoteError, urllib.error.HTTPError)):
        status = error.status if isinstance(error, RemoteError) else error.code
        detail = 'HTTP ' + str(status) if isinstance(status, int) else 'HTTP request failed'
    if isinstance(error, RemoteError) and error.flow and str(error) in _FLOW_DIAGNOSTICS:
        detail += '. ' + _FLOW_DIAGNOSTICS[str(error)]
    if isinstance(error, RemoteError) and error.flow and error.html_denial:
        detail += '. Flow returned an HTML access denial. Check hosting access controls for worker API requests.'
    print('Flow worker failed during ' + (phase or _phase.get()) + ': ' + detail, file=sys.stderr, flush=True)


def _flow_api_connection(address, timeout=20, source_address=None):
    """Prefer reachable IPv4 without globally changing DNS or disabling IPv6."""
    budget=float(timeout) if isinstance(timeout,(int,float)) else 20.0
    until=time.monotonic()+budget
    candidates=socket.getaddrinfo(address[0],address[1],0,socket.SOCK_STREAM)
    candidates.sort(key=lambda item:item[0]!=socket.AF_INET)
    error=OSError('No Flow API address was available')
    for family,kind,protocol,_,endpoint in candidates:
        remaining=until-time.monotonic()
        if remaining<=0:raise TimeoutError('Flow API connection deadline expired')
        connection=socket.socket(family,kind,protocol)
        try:
            connection.settimeout(min(4,remaining))
            if source_address:connection.bind(source_address)
            connection.connect(endpoint)
            connection.settimeout(budget)
            return connection
        except OSError as failure:
            error=failure;connection.close()
    raise error


class _FlowHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self,*args,**kwargs):
        super().__init__(*args,**kwargs)
        self._create_connection=_flow_api_connection


class _FlowHTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self,request):
        return self.do_open(_FlowHTTPSConnection,request,context=self._context)


def flow_api_opener(*handlers):
    return urllib.request.build_opener(*handlers,_FlowHTTPSHandler())


def json_request(url, token=None, data=None, method=None, headers=None, *, expected_origin=None, timeout=None):
    request_headers = {'Accept': 'application/json', 'User-Agent': 'NileframeFlow/0.1', **(headers or {})}
    if token:
        request_headers['Authorization'] = 'Bearer ' + token
    if data is not None:
        request_headers['Content-Type'] = 'application/json'
    request = urllib.request.Request(url, data=json.dumps(data).encode() if data is not None else None,
                                     headers=request_headers, method=method or ('POST' if data is not None else 'GET'))
    # API requests must not follow redirects with bearer credentials.
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *_args, **_kwargs):
            return None
    try:
        with flow_api_opener(NoRedirect).open(request, timeout=timeout if timeout is not None else 60 if url.endswith('/parts') else 20) as response:
            payload = response.read(2_000_001)
            if len(payload) > 2_000_000:
                raise RemoteError(502, 'large_response')
            return json.loads(payload) if payload else {}
    except urllib.error.HTTPError as error:
        raw = b''
        try:
            raw = error.read(16000)
            body = json.loads(raw)
        except (ValueError, OSError):
            body = {}
        if not isinstance(body, dict):
            body = {}
        parsed = urllib.parse.urlsplit(url)
        trusted = expected_origin is not None and parsed.scheme + '://' + parsed.netloc == expected_origin
        html_denial = error.code == 403 and ('text/html' in (error.headers.get('Content-Type') or '').lower() or raw.lstrip().startswith(b'<'))
        raise RemoteError(error.code, body.get('code', 'request_failed'), body.get('error', 'Remote request failed'), flow=trusted, html_denial=html_denial) from None

def checked_url(value, allow_loopback=False):
    parsed = urllib.parse.urlsplit(value)
    if parsed.username or parsed.password or parsed.fragment or parsed.scheme not in {'http', 'https'}:
        raise ValueError('Invalid transfer URL')
    if parsed.scheme != 'https' and not (allow_loopback and parsed.hostname in {'localhost', '127.0.0.1', '::1'}):
        raise ValueError('Transfers require HTTPS')
    return parsed


CUSTOM_SOURCE_SITES = {
    'HQPorner': {'hosts': {'hqporner.com','www.hqporner.com','m.hqporner.com'}, 'root': 'https://hqporner.com/',
                 'detail': re.compile(r'^/hdporn/[0-9]+-[A-Za-z0-9_-]+[.]html$'), 'button': None, 'script_hosts': set(),
                 'encodings': {'utf-8'}},
    'JOSPorn': {'hosts': {'josporn.club', 'www.josporn.club'}, 'root': 'https://josporn.club/',
                'detail': re.compile(r'^/videos/[0-9]+(?:-[a-z0-9-]+)?/?$'), 'button': None, 'script_hosts': set(),
                'encodings': {'utf-8'}},
    'JoysPorn': {'hosts': {'joysporn.com', 'www.joysporn.com'}, 'root': 'https://joysporn.com/',
                 'detail': re.compile(r'^/view/[0-9]+/?$'), 'button': '#dlink',
                 'script_hosts': {'static.cloudflareinsights.com'}, 'encodings': {'utf-8', 'windows-1251', 'cp1251'}},
    'RexPorn': {'hosts': {'rexporn.pro', 'www.rexporn.pro'}, 'root': 'https://rexporn.pro/',
                'detail': re.compile(r'^/watch/[0-9]+/?$'), 'button': '#download',
                'script_hosts': {'ssl.p.jwpcdn.com'}, 'encodings': {'utf-8', 'windows-1251', 'cp1251'}},
    'FullPorn': {'hosts': {'www.fullporn.to'}, 'root': 'https://www.fullporn.to/',
                 'detail': re.compile(r'^/videos/[0-9]+/[a-z0-9-]+/?$'), 'button': None, 'script_hosts': set(),
                 'encodings': {'utf-8'}},
}

# Site-specific navigation stays inside the existing authenticated worker.
_CATALOG = {
    'Porn00': ('www.porn00.org','/latest-vids/','/categories-list/','category-name','/searching/?q=',r'/video/[\w/-]+'),
    'PornHD8K': ('en8.pornhd8k.me','/porn-hd-videos','/','category','/search/',r'/movies/[\w./-]+'),
    'FullPorner': ('fullporner.com','/','/category','category','/search?q=',r'/watch/[\w/-]+'),
    'CzechVideo': ('czechvideo.net','/lastnews/','/','','',r'/[\w/-]+[.]html'),
    'JAVGuru': ('jav.guru','/','/','category','/?s=',r'/[0-9]+/[\w-]+/?'),
}
for _name, (_host, _, _, _, _, _pattern) in _CATALOG.items():
    CUSTOM_SOURCE_SITES[_name] = dict(hosts={_host},root='https://'+_host+'/',
        detail=re.compile(_pattern,re.ASCII),button='h1, .fullstory, .infometa',
        script_hosts={'cdnjs.cloudflare.com','static.xiaoshenke.net'} if _name=='FullPorner' else set(),
        encodings={'utf-8','windows-1251','cp1251','ascii'})


def _catalog_category(provider,path):
    prefix=_CATALOG[provider][3]
    return path!='/lastnews/' and re.fullmatch('/'+(prefix+'/' if prefix else '')+r'([\w-]+)/?',path,re.ASCII)


def _catalog_listing(provider,category,query,page,**limits):
    host,home,_,_,search,_=_CATALOG[provider]
    root='https://'+host
    address=root+home
    form=None
    if category.startswith('category:'):
        address=custom_source_url(provider,query,kind='listing')
        match=_catalog_category(provider,urllib.parse.urlsplit(address).path)
        if not match or category!='category:'+match[1].lower():raise ValueError('Invalid category')
    elif query:
        if provider=='CzechVideo':
            form=dict(do='search',subaction='search',story=query,search_start=str(page),full_search='0')
            address=root+'/'
        elif provider=='Porn00':
            address=root+'/searching/?'+urllib.parse.urlencode(dict(q=query,from_videos=page,from_albums=page))
        else:address=root+search+urllib.parse.quote(query,safe='')
    elif provider=='Porn00' and category in {'feed:popular','feed:top-rated'}:
        address=root+('/popular-vids/' if category=='feed:popular' else '/top-vids/')
    elif category!='feed:latest':raise ValueError('Unsupported feed')
    first=page if form or provider=='Porn00' and query and not category.startswith('category:') else 1
    seen=set()
    for number in range(first,page+1):
        if address in seen:raise ValueError('Repeated provider page')
        seen.add(address)
        soup=_custom_fetch_html(provider,address,form=form,**limits)
        following=None
        for a in soup.select('a[href]'):
            if form and 'list_submit('+str(number+1)+')' in a.get('onclick',''):
                following=root+'/'
                break
            if 'next' not in a.get('rel',[]) and a.get_text(strip=True)!=str(number+1):continue
            try:link=custom_source_url(provider,urllib.parse.urljoin(address,a['href']),kind='listing')
            except ValueError:continue
            if link not in seen:
                following=link
                if 'next' in a.get('rel',[]):break
        if number<page:
            if not following:raise ValueError('Provider pagination continuation is unavailable')
            address=following
    rows={}
    for a in soup.select('.short-story a[href]' if provider=='CzechVideo' else 'a[href]'):
        try:url=custom_source_url(provider,urllib.parse.urljoin(address,a['href']))
        except ValueError:continue
        card=a.find_parent(class_=re.compile(r'\b(short-story|item|ml-item)\b')) or a.find_parent('article') or a.parent
        img=a.find('img') or card.find('img')
        if not img or url in rows:continue
        thumb=next((img.get(k) for k in ('data-original','data-src','data-lazy-src','src') if img.get(k)),'')
        title=a.get('title') or img.get('alt') or a.get_text(' ',strip=True) or card.get_text(' ',strip=True)
        duration=re.search(r'(?:\d+:)?\d+:\d\d',card.get_text(' ',strip=True))
        if title:rows[url]=dict(url=url,title=bounded_text(title,200),thumbnail=urllib.parse.urljoin(address,thumb) if thumb else '',
            duration=duration[0] if duration else '',referenceCode='')
    return list(rows.values()),bool(following)


def _catalog_files(provider,address,soup,**limits):
    files={}
    if provider=='Porn00':
        props=dict(re.findall(r'''(video(?:_alt\d*)?_url(?:_text)?)['"]?\s*:\s*['"]([^'"]+)''',str(soup)))
        for key,value in props.items():
            label=re.search(r'\d{3,4}',props.get(key+'_text',''))
            if label and value.startswith(CUSTOM_SOURCE_SITES[provider]['root']+'get_file/'):
                files[label[0]]=custom_source_url(provider,value,kind='media')
    elif provider=='FullPorner':
        frame=soup.select_one('iframe[src*="/player/"]')
        if frame:
            player=urllib.parse.urljoin(address,frame['src'])
            soup=_custom_rendered_html(provider,custom_source_url(provider,player,kind='player'),kind='player',**limits)
            address=getattr(soup,'_flow_source_url',None) or player
        for node in soup.select('source[src]'):
            try:url=custom_source_url(provider,urllib.parse.urljoin(address,node['src']),kind='media')
            except ValueError:continue
            path=urllib.parse.urlsplit(url).path
            # The video ID can have as many digits as a resolution.
            quality=re.match(r'^/(?:vid/|s[0-9]+/(?:c[0-9]+/)?)[0-9]+/([0-9]{3,4})(?:/|$)',path)
            if not quality:
                quality=re.fullmatch(r'([0-9]{3,4})p?',node.get('label') or node.get('title') or '',re.I) or re.search(r'/([0-9]{3,4})p?(?:[./]|$)',path)
            if quality:files[quality[1]]=url
    return files


_CUSTOM_REQUEST_LOCK = threading.Lock()
_CUSTOM_REQUEST_LAST = {}
_CUSTOM_REQUEST_GAP = 0.35


def _custom_path(value):
    """Decode once for checks and reject ambiguous or traversal-bearing paths."""
    parts = urllib.parse.urlsplit(value)
    raw = parts.path or '/'
    if re.search(r'%(?:2f|5c|2e)', raw, re.I) or '\\' in raw or any(ord(char) < 32 for char in raw):
        raise ValueError('Invalid source path')
    decoded = urllib.parse.unquote(raw, errors='strict')
    if ('\\' in decoded or any(segment in {'.', '..'} for segment in decoded.split('/'))
            or re.search(r'%(?:2f|5c|2e)', decoded, re.I)):
        raise ValueError('Invalid source path')
    return parts, decoded


def custom_source_url(provider, value, *, kind='detail'):
    """Validate an exact public page or media URL without widening the UAV allowlist."""
    config = CUSTOM_SOURCE_SITES.get(provider)
    if not config or not isinstance(value, str) or len(value) > 4096:
        raise ValueError('Unsupported source provider or URL')
    parts, path = _custom_path(value)
    if (parts.scheme != 'https' or parts.username or parts.password or parts.fragment
            or parts.port not in (None, 443)
            or (kind != 'media' and (parts.hostname or '').lower() not in config['hosts'])):
        raise ValueError('Source URL is outside the provider allowlist')
    if kind == 'detail':
        if parts.query or not config['detail'].fullmatch(path):
            raise ValueError('Invalid provider video URL')
    elif kind == 'listing':
        valid = False
        if provider == 'HQPorner':
            valid = bool(re.fullmatch(r'/(?:|hdporn/[0-9]+/?|random-porn/?|studio/free-brazzers-videos(?:/[0-9]+)?/?|actress/[A-Za-z0-9_-]+(?:/[0-9]+)?/?|categories/?|category/[a-z0-9_-]+(?:/[0-9]+)?/?|top(?:/(?:week|month))?(?:/[0-9]+)?/?)',path))
        elif provider == 'JOSPorn':
            valid = bool(re.fullmatch(r'/(?:|[a-z][a-z0-9-]*(?:/page/[0-9]+)?|search/[^/?#]{1,256}/page-[0-9]+)/?', path))
        elif provider == 'JoysPorn':
            valid = bool(re.fullmatch(r'/(?:|ilisting\.html|index\.php|cat/[0-9]+(?:/page/[0-9]+)?|(?:latest|most-popular|top-rated|apapu|viewsing)(?:/page/[0-9]+)?|search(?:/page/[0-9]+)?|page/[0-9]+)/?', path))
        elif provider == 'RexPorn':
            valid = bool(re.fullmatch(r'/(?:|(?:most-popular|top-rated)(?:/page-[0-9]+\.html)?|page-[0-9]+\.html|videos/search(?:/(?:page-[0-9]+\.html|[0-9]+))?|[a-z0-9-]+(?:/page-[0-9]+\.html)?)/?', path))
        elif provider == 'FullPorn':
            valid = bool(re.fullmatch(r'/(?:|latest-updates(?:/[0-9]+)?|most-popular(?:/[0-9]+)?|top-rated(?:/[0-9]+)?|categories(?:/[a-z0-9-]+(?:/[0-9]+)?)?|search(?:/[0-9]+|/page/[0-9]+)?)/?', path))
        elif provider in _CATALOG:
            valid=bool(_catalog_category(provider,path) or re.fullmatch(r'/(?:|(?:home|latest-vids|categories-list|top-vids|popular-vids|searching|porn-hd-videos|category|category-name|search|lastnews|page)(?:/[\w .+-]+)*/?|[\w-]+/page/\d+/?)',path))
        if not valid:
            raise ValueError('Invalid provider listing URL')
    elif kind=='player' and provider=='FullPorner':
        if not re.fullmatch(r'/player/[\w/-]+',path):raise ValueError('Invalid player URL')
    elif kind == 'media':
        host = (parts.hostname or '').lower()
        # CDN names rotate. Only provider-selected MP4 links reach this branch.
        # Check the exact authority here and pin public DNS at connection time.
        allowed_media = (len(host)<=253 and parts.netloc.lower() in {host,host+':443'}
                         and not any(ord(c)<=32 or ord(c)==127 for c in value)
                         and re.fullmatch(r'(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z]{2,63}',host)
                         and not host.endswith(('.localhost','.internal','.local','.test','.example','.invalid','.onion','.arpa')))
        if (parts.scheme != 'https' or parts.username or parts.password or parts.port not in (None, 443)
                or parts.fragment or not allowed_media or not path.startswith('/')
                or not (re.search(r'\.mp4(?:/|$)', path, re.I) or provider=='FullPorner' and host=='xiaoshenke.net' and re.fullmatch(r'/vid/[0-9]+/[0-9]{3,4}',path) or provider=='FullPorner' and re.fullmatch(r'v[0-9]+[.]xiaoshenke[.]net',host) and re.fullmatch(r'/s[0-9]+/(?:c[0-9]+/)?[0-9]+/[0-9]{3,4}/[^/]+/[^/]+',path) or provider=='Porn00' and host=='www.porn00.org' and path.startswith('/get_file/'))):
            raise ValueError('Source media URL is outside the provider allowlist')
    else:
        raise ValueError('Invalid source URL kind')
    if parts.query and len(parts.query) > 2048:
        raise ValueError('Source URL query is too long')
    return urllib.parse.urlunsplit((parts.scheme, parts.netloc, parts.path, parts.query, ''))


def custom_provider_for_url(value):
    """Return the exact custom provider for a validated video-detail URL."""
    for provider in CUSTOM_SOURCE_SITES:
        try:
            custom_source_url(provider, value, kind='detail')
            return provider
        except (TypeError, ValueError):
            continue
    return None


def _custom_cancelled(cancel_check, deadline):
    return bool(cancel_check and cancel_check()) or deadline is not None and time.monotonic() >= deadline


def _custom_is_challenge(title, html, has_content=False):
    # A terminal Cloudflare block is not an interactive verification. In
    # particular, do not offer a five-minute viewer for a page with no control.
    document=str(html)
    if (re.search(r'''id\s*=\s*["']cf-error-details["']''',document,re.I)
            and 'sorry, you have been blocked' in re.sub(r'<[^>]+>',' ',document).casefold()):
        raise ValueError('Provider blocked this worker; no interactive verification is available')
    title = str(title or '').casefold()
    # Challenge documents can have a localized title and a heading matching
    # the detail selector. A generic embedded widget on a normal page is
    # insufficient evidence to stream that page to the verification viewer.
    if re.search(r"""<form\b[^>]*\bid\s*=\s*["']challenge-form["'][^>]*>""",document,re.I) and re.search(
            r"""(?:/cdn-cgi/challenge-platform/|\bcf-chl-|<iframe\b[^>]*\bsrc\s*=\s*["']https://challenges\.cloudflare\.com/)""",document,re.I):
        return True
    if 'just a moment' in title or 'attention required' in title:
        return True
    return not has_content and bool(re.search(r'cf-chl-|challenge-platform|checking your browser', str(html), re.I))


LOCAL_VISIBLE_CHROME = False
_PERSISTENT_SITES = frozenset({'HQPorner','JAVGuru'})
_SOURCE_BROWSER = threading.local()
_VERIFICATION = threading.local()


def _with_worker_verification(method):
    def invoke(worker,*args,**kwargs):
        previous=getattr(_VERIFICATION,'worker',None)
        _VERIFICATION.worker=worker
        try:return method(worker,*args,**kwargs)
        finally:_VERIFICATION.worker=previous
    return invoke


def _source_goto(page,address,*,timeout):
    """Keep an actual challenge document if its navigation times out mid-check."""
    documents=[]
    def observed(response):
        if response.request.resource_type=='document' and response.frame==page.main_frame:documents.append(response)
    page.on('response',observed)
    try:
        return page.goto(address,wait_until='domcontentloaded',timeout=timeout)
    except Exception:
        if documents:
            try:
                html=page.content()
                content=bool(page.locator('h1,h3.meta-data-title a,#leftcategories a,video').count())
                if _custom_is_challenge(page.title(),html[:100000],content):return documents[-1]
            except Exception:pass
        raise
    finally:page.remove_listener('response',observed)


def _browser_navigation_interrupted(error):
    if not any(cls.__module__.startswith('playwright.') for cls in type(error).__mro__):return False
    message=str(error).casefold()
    return any(part in message for part in ('execution context was destroyed','page is navigating','cannot find context with specified id','frame was detached'))


def _cloudflare_verification_code(message):
    match=re.search(r'(?:cloudflare turnstile|turnstile).{0,40}(?:error|failed).{0,20}\b([1-6][0-9]{5})\b',str(message)[:512],re.I)
    return match.group(1) if match else None


def _browser_page_read(page,method,*,cancel_check=None,deadline=None):
    for attempt in range(12):
        if _custom_cancelled(cancel_check,deadline):raise StopWork()
        try:return getattr(page,method)()
        except Exception as error:
            if not _browser_navigation_interrupted(error):raise
            if attempt==11:raise ValueError('Provider browser kept navigating before its page was ready') from None
            page.wait_for_timeout(250)


def _manual_source_verification(page,provider,selector,*,cancel_check=None,deadline=None):
    """Relay only authenticated operator gestures to the waiting worker page."""
    worker=getattr(_VERIFICATION,'worker',None)
    if worker is None:return False
    def challenged():
        if provider=='Runner':
            return page.url=='about:blank' and not page.locator('#finished').count()
        return _custom_is_challenge(page.title(),page.content()[:100000],bool(page.locator(selector).count()))
    if not challenged():return False
    session=None;completed=False;ack=0;delivered=0;started=time.monotonic()
    until=min(started+300,worker.deadline-30,deadline if deadline is not None else float('inf'))
    rejected=[]
    def observed(message):
        code=_cloudflare_verification_code(getattr(message,'text',''))
        if code and code.startswith(('300','600')):rejected[:]=[code]
    page.on('console',observed)
    try:
        if provider!='Runner' and LOCAL_VISIBLE_CHROME and sys.platform=='win32':
            # Keep the same page, cookies and redirect chain. Never relay desktop
            # frames or accept remote mouse/keyboard input in this mode.
            print('Complete website verification directly in the local Chrome window for '+provider+'.',flush=True)
            page.bring_to_front()
            while time.monotonic()<until:
                if worker.stop.is_set() or _custom_cancelled(cancel_check,deadline):raise StopWork()
                if page.is_closed():return False
                try:
                    if not challenged() and page.locator(selector).count():
                        print('Verification finished. Resuming '+provider+'.',flush=True)
                        return True
                except Exception as error:
                    if not _browser_navigation_interrupted(error):raise
                page.wait_for_timeout(300)
            if rejected:raise ValueError('Cloudflare verification failed (code '+rejected[-1]+').')
            return False
        opened=worker.api('/verification/open',{'provider':provider})
        session=opened['id'];poll_inputs=opened.get('inputPolling') is True;next_frame=0;viewed=0
        while time.monotonic()<until:
            try:
                if worker.stop.is_set() or _custom_cancelled(cancel_check,deadline):raise StopWork()
                challenge=challenged()
                if not challenge:
                    if page.locator(selector).count():completed=True;return True
                    page.wait_for_timeout(250);continue
                # A retryable widget error can be followed by another manual
                # attempt in the same tab. Keep accepting operator input.
                viewport=page.viewport_size or {'width':1280,'height':720}
                if not poll_inputs or time.monotonic()>=next_frame:
                    image=base64.b64encode(page.screenshot(type='jpeg',quality=45,scale='css',timeout=5000)).decode()
                    if len(image)>350000:return False
                    # Never display a normal source page after verification finishes.
                    if not challenged():continue
                    path='/verification/'+session+'/frame';data={'image':image,**viewport,'ack':ack}
                    data['delivered']=delivered
                    if rejected:data['widgetError']=rejected[-1]
                    next_frame=time.monotonic()+(0.4 if poll_inputs and viewed else 1.5)
                else:
                    path='/verification/'+session+'/events';data={'ack':ack}
                for attempt in range(3):
                    try:
                        result=worker.api(path,data)
                        break
                    except (OSError,RemoteError) as error:
                        if isinstance(error,RemoteError) and error.status not in {408,500,502,503,504}:raise
                        if attempt==2 or _custom_cancelled(cancel_check,deadline):raise
                        page.wait_for_timeout(500)
                if not result.get('active'):
                    if rejected:raise ValueError('Cloudflare verification failed (code '+rejected[-1]+').')
                    return False
                viewed=result.get('viewedAt',0)
                # Input and view receipts are stamped by Flow, not this machine.
                server_time=result.get('serverTime') or time.time()
                if viewed and server_time-viewed>60:return False
                for action in result.get('inputs',[]):
                    number=int(action['id'])
                    if number<=ack:continue
                    ack=number
                    if not challenged():break
                    version=int(action.get('frame_version',0))
                    current=int(result.get('frameVersion',0))
                    # The API already validates the displayed frame on acceptance.
                    # A subsequent screenshot must not silently invalidate that
                    # accepted gesture before delivery. Bound its queue age instead.
                    stamp=action.get('created_at')
                    try:age=server_time-float(stamp) if stamp is not None else None
                    except (ValueError,TypeError,OverflowError):age=float('inf')
                    recent=0<=age<=15 if age is not None else current-2<=version
                    if 1<=version<=current and recent:
                        if action.get('kind') in {'click','move'} and 0<=action.get('x',-1)<viewport['width'] and 0<=action.get('y',-1)<viewport['height']:
                            page.bring_to_front()
                            if action['kind']=='move':page.mouse.move(action['x'],action['y'])
                            else:
                                rejected.clear()
                                page.mouse.click(action['x'],action['y'])
                                delivered+=1
                                next_frame=0
                        elif action.get('kind')=='key' and action.get('key') in {'Tab','Enter','Space','Escape'}:
                            page.bring_to_front()
                            page.keyboard.press(action['key'])
                            if action['key'] in {'Enter','Space'}:
                                delivered+=1
                                next_frame=0
                    ack=number
                page.wait_for_timeout(250 if poll_inputs and viewed else 1500)
            except Exception as error:
                if not _browser_navigation_interrupted(error):raise
                if worker.stop.is_set() or _custom_cancelled(cancel_check,deadline):raise StopWork()
                page.wait_for_timeout(250)
        if rejected:raise ValueError('Cloudflare verification failed (code '+rejected[-1]+').')
        return False
    finally:
        try:page.remove_listener('console',observed)
        except Exception:pass
        if session:
            try:worker.api('/verification/'+session+'/close',{'completed':completed})
            except Exception:pass


def _source_driver_process(manager):
    process=getattr(getattr(getattr(manager,'_client',None),'_transport',None),'_proc',None)
    pid=getattr(process,'pid',None)
    if type(pid) is not int or pid<=0:return None
    import psutil
    try:
        driver=psutil.Process(pid)
        if driver.ppid()!=os.getpid():raise ValueError('Browser driver is not owned by this worker')
        return driver
    except psutil.NoSuchProcess:return None


def _stop_source_driver(driver):
    import psutil
    try:
        if not driver.is_running() or driver.ppid()!=os.getpid():return
        children=driver.children(recursive=True)
        for process in reversed(children):
            try:process.kill()
            except psutil.Error:pass
        driver.kill()
    except psutil.Error:pass


def close_source_browser(*, idle_only=False):
    close_source_http(idle_only=idle_only)
    state=getattr(_SOURCE_BROWSER,'state',None)
    if not state or idle_only and time.monotonic()-state['last_used']<30:return
    _SOURCE_BROWSER.state=None
    driver=state.get('driver_process')
    def recover():
        print('Flow browser cleanup timed out; resetting this worker browser.',file=sys.stderr,flush=True)
        _stop_source_driver(driver)
    guard=threading.Timer(10,recover) if driver is not None else None
    if guard:guard.daemon=True;guard.start()
    # Keep this worker's per-site browser state in memory across idle shutdowns.
    # It is never logged, persisted to disk or copied into the HTTP client.
    try:
        try:
            profile=None if state['provider'] in _PERSISTENT_SITES else state['context'].storage_state()
            if profile is not None and len(json.dumps(profile).encode())<=256000:
                if not hasattr(_SOURCE_BROWSER,'profiles'):_SOURCE_BROWSER.profiles={}
                profiles=_SOURCE_BROWSER.profiles
                if len(profiles)>=16 and state['provider'] not in profiles:profiles.pop(next(iter(profiles)))
                profiles[state['provider']]=(time.monotonic(),profile)
        except Exception:pass
        if state['provider']=='HQPorner':_SOURCE_BROWSER.hq_closed=time.monotonic()
        try:state['context'].close()
        except Exception:pass
        if state['provider'] not in _PERSISTENT_SITES:
            try:state['browser'].close()
            except Exception:pass
        try:state['manager'].__exit__(None,None,None)
        except Exception:pass
    finally:
        if guard:guard.cancel()
        try:
            future=state['manager']._client._transport.on_error_future
            if future.done() and not future.cancelled():future.exception()
        except Exception:pass


def _source_browser_launch_options(timeout):
    virtual=sys.platform.startswith('linux') and os.environ.get('FLOW_BROWSER_VIRTUAL_DISPLAY')=='1'
    if virtual:
        display=os.environ.get('DISPLAY','')
        authority=os.environ.get('XAUTHORITY','')
        if not re.fullmatch(r':[0-9]+(?:\.[0-9]+)?',display) or not authority or not Path(authority).is_file():
            raise ValueError('Private source browser display is unavailable')
    desktop=LOCAL_VISIBLE_CHROME and sys.platform=='win32'
    return {'headless':not (virtual or desktop),'channel':'chrome','timeout':timeout,'args':['--disk-cache-size=4194304']}


@contextmanager
def _source_browser(provider,timeout):
    # One ordinary browser/tab per worker thread, retained between source calls.
    # Site switches and idle gaps reset the context, matching the reference app.
    from playwright.sync_api import sync_playwright
    state=getattr(_SOURCE_BROWSER,'state',None)
    if state and (state['provider']!=provider or not state['browser'].is_connected() or time.monotonic()-state['last_used']>=30):
        close_source_browser();state=None
    if state is None:
        manager=sync_playwright();playwright=manager.__enter__()
        try:
            options=_source_browser_launch_options(timeout)
            if provider in _PERSISTENT_SITES:
                # A private Chrome profile survives browser idle shutdown, but
                # never crosses worker sessions or uses a desktop profile.
                if not hasattr(_SOURCE_BROWSER,'folders'):_SOURCE_BROWSER.folders={}
                folder=_SOURCE_BROWSER.folders.get(provider)
                if folder and provider=='HQPorner' and time.monotonic()-getattr(_SOURCE_BROWSER,'hq_closed',0)>=3600:
                    folder.cleanup()
                    folder=None
                if folder is None:
                    folder=tempfile.TemporaryDirectory(prefix='flow-'+provider.lower()+'-',ignore_cleanup_errors=True)
                    _SOURCE_BROWSER.folders[provider]=folder
                context=playwright.chromium.launch_persistent_context(folder.name,accept_downloads=False,**options)
                browser=context.browser
                page=context.pages[0] if context.pages else context.new_page()
                for other in context.pages[1:]:other.close()
            else:
                browser=playwright.chromium.launch(**options)
                profile=getattr(_SOURCE_BROWSER,'profiles',{}).get(provider)
                storage={'storage_state':profile[1]} if profile and time.monotonic()-profile[0]<3600 else {}
                context=browser.new_context(accept_downloads=False,**storage);page=context.new_page()
            print('Flow source browser provider='+provider+' mode='+('headless' if options['headless'] else 'local-desktop' if LOCAL_VISIBLE_CHROME else 'private-virtual-display'),file=sys.stderr,flush=True)
            context.on('page',lambda other:other.close() if other is not page else None)
        except BaseException:
            manager.__exit__(*sys.exc_info());raise
        state={'provider':provider,'manager':manager,'browser':browser,'context':context,'page':page,'last_used':time.monotonic(),'fresh':True,'driver_process':_source_driver_process(manager)}
        _SOURCE_BROWSER.state=state
    state['context'].unroute('**/*')
    try:yield state
    finally:state['last_used']=time.monotonic();state['fresh']=False


def _jos_rendered_html(address, *, cancel_check=None, deadline=None):
    from bs4 import BeautifulSoup
    if not custom_playwright_available():raise ValueError('The standard browser runtime is required for JOSPorn')
    from playwright.sync_api import TimeoutError as BrowserTimeout
    timeout=min(25000,max(1,int((deadline-time.monotonic())*1000))) if deadline else 25000
    with _source_browser('JOSPorn',timeout) as state:
        context,page=state['context'],state['page']
        def route_request(route):
            parts=urllib.parse.urlsplit(route.request.url)
            if (parts.scheme=='https' and parts.hostname in {'josporn.club','www.josporn.club','static.cloudflareinsights.com','challenges.cloudflare.com'}
                    and route.request.resource_type!='media' and (parts.hostname=='challenges.cloudflare.com' or route.request.resource_type not in {'image','font'})):route.continue_()
            else:route.abort()
        context.route('**/*',route_request)
        # The reference initializes its category/home page before a first detail.
        root=CUSTOM_SOURCE_SITES['JOSPorn']['root']
        # Category discovery and Latest use the same document. Keep a short
        # snapshot in this browser session only, never a failed response.
        cached=state.get('home')
        if address==root and cached and time.monotonic()-cached[0]<30:
            if _custom_cancelled(cancel_check,deadline):raise StopWork()
            soup=BeautifulSoup(cached[1],'html.parser')
            soup._flow_source_url=cached[2]
            return soup
        targets=[root,address] if state['fresh'] and address!=root else [address]
        for target in targets:
            if _custom_cancelled(cancel_check,deadline):raise StopWork()
            response=_source_goto(page,target,timeout=timeout)
            if response is None:raise ConnectionError('Provider navigation returned no response')
            selector='#leftcategories a, a[href*="/videos/"] img' if '/videos/' not in urllib.parse.urlsplit(target).path else '#leftcategories a, .story_description, video'
            wait=min(timeout,max(1,int((deadline-time.monotonic())*1000))) if deadline else timeout
            try:page.locator(selector).first.wait_for(state='attached',timeout=wait)
            except BrowserTimeout:
                if _custom_is_challenge(page.title(),page.content()[:100000],False):
                    if not _manual_source_verification(page,'JOSPorn',selector,cancel_check=cancel_check,deadline=deadline):raise ValueError('Provider access challenge; automatic browsing is disabled') from None
                else:
                    if not 200<=response.status<300:raise urllib.error.HTTPError(target,response.status,'Provider page request failed',{},None) from None
                    raise ValueError('Provider page did not render its category navigation') from None
            if _custom_cancelled(cancel_check,deadline):raise StopWork()
            if target==root and page.url==root:
                html=page.content()
                if len(html.encode('utf-8'))>2000000:raise ValueError('Provider response too large')
                if _custom_is_challenge(page.title(),html,True):raise ValueError('Provider access challenge; automatic browsing is disabled')
                if 200<=response.status<300 and 'leftcategories' in html and '/videos/' in html:
                    state['home']=(time.monotonic(),html,page.url)
        custom_source_url('JOSPorn',page.url,kind='detail' if '/videos/' in urllib.parse.urlsplit(address).path else 'listing')
        soup=BeautifulSoup(page.content(),'html.parser')
        soup._flow_source_url=page.url
        return soup


def _hq_embed_url(value):
    parts,path=_custom_path(value)
    if (parts.scheme!='https' or parts.hostname not in {'mydaddy.cc','www.mydaddy.cc'}
            or parts.port not in (None,443) or parts.username or parts.password or parts.fragment
            or not re.fullmatch(r'/[A-Za-z0-9_./~-]+',path) or len(value)>4096):
        raise ValueError('Provider embed URL is outside the source allowlist')
    return value


def _curl_request_code(error):
    # Streaming failures use the base RequestException, even for timeouts.
    if not any(base.__module__.startswith('curl_cffi.') for base in type(error).__mro__):return None
    code=getattr(error,'code',None)
    return int(code) if isinstance(code,int) and 0<=code<=100 else None


def _curl_transient_failure(error):
    return _curl_request_code(error) in {5,6,7,8,16,18,23,26,28,52,55,56,61,81,89,92,95,96}


class _SourceResponse:
    def __init__(self,session,response,*,close_session=True):
        self.session,self.response=session,response
        self.close_session=close_session
        self.headers=response.headers
        self.parts=iter(response.iter_content(chunk_size=64*1024))
    def __enter__(self): return self
    def __exit__(self,kind,error,trace):
        if kind is None:return self.close()
        # Preserve the read/cancellation error if cleanup also fails.
        try:self.close()
        except Exception:pass
        if not self.close_session:_discard_source_http(self.session)
    def geturl(self): return self.response.url
    def read1(self,_size): return next(self.parts,b'')
    def read(self,size=-1): return self.read1(size)
    def close(self):
        try:self.response.close()
        finally:
            if self.close_session:self.session.close()


_SOURCE_HTTP = threading.local()
_SOURCE_HTTP_IDLE_SECONDS = 3600


def _discard_source_http(session):
    state=getattr(_SOURCE_HTTP,'state',None)
    if state and state['session'] is session:_SOURCE_HTTP.state=None
    if session is not None:
        try:session.close()
        except Exception:pass


def close_source_http(*,idle_only=False):
    state=getattr(_SOURCE_HTTP,'state',None)
    if not state or idle_only and time.monotonic()-state['last_used']<_SOURCE_HTTP_IDLE_SECONDS:return
    _discard_source_http(state['session'])


def _hq_open(address,*,kind='listing',referer='https://hqporner.com/',timeout=12):
    validate=(lambda value:custom_source_url('HQPorner',value,kind='media')) if kind=='media' else _hq_embed_url if kind=='embed' else lambda value:custom_source_url('HQPorner',value,kind=kind)
    return _curl_source_open(address,validate=validate,referer=referer,timeout=timeout,reuse_session=kind!='media',pin_media=kind=='media',headers={'Accept-Language':'en-US,en;q=0.9','User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/93.0.4577.63 Safari/537.36'})


def _curl_media_open(provider,address,*,referer,timeout,deadline=None,cancel_check=None):
    # Many source CDNs bind the signed media URL to the exact video page that
    # produced it. Replacing that with the site root makes an otherwise valid
    # link look like a hotlink and commonly returns 403.
    referer=custom_source_url(provider,referer,kind='detail')
    if provider=='HQPorner':return _hq_open(address,kind='media',referer=referer,timeout=timeout)
    return _reference_media_open(provider,address,referer=referer,timeout=timeout,deadline=deadline,cancel_check=cancel_check)


class _CurlMediaResponse:
    """The reference preview streams non-HQ media with the system curl binary."""
    def __init__(self,process,address,headers):
        self.process,self.address,self.headers=process,address,headers
    def __enter__(self):return self
    def __exit__(self,*_args):self.close()
    def geturl(self):return self.address
    def read1(self,size):
        data=self.process.stdout.read1(size)
        if not data:
            code=self.process.wait(timeout=5)
            if code==28:raise TimeoutError('Provider media stream timed out')
            if code:raise http.client.IncompleteRead(b'')
        return data
    def read(self,size=-1):return self.read1(size)
    def close(self):
        if self.process.poll() is None:
            self.process.terminate()
            try:self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:self.process.kill();self.process.wait()
        self.process.stdout.close()


def _reference_media_open(provider,address,*,timeout,referer=None,deadline=None,cancel_check=None):
    # Match jos.py's ordinary curl stream. Validate and pin each redirect here
    # rather than giving curl permission to follow an unvalidated destination.
    binary=shutil.which('curl.exe' if os.name=='nt' else 'curl')
    if not binary:raise ValueError('The standard curl media runtime is not installed')
    referer=custom_source_url(provider,referer,kind='detail') if referer else CUSTOM_SOURCE_SITES[provider]['root']
    for hop in range(5):
        if _custom_cancelled(cancel_check,deadline):raise StopWork()
        address=custom_source_url(provider,address,kind='media')
        route=_public_media_route(address)
        command=[binary,'-q','-sS','--proto','=https','--max-redirs','0','--noproxy','*',
                 '--connect-timeout',str(min(12,timeout)),'--speed-limit','1','--speed-time',str(max(1,int(timeout))),
                 '--resolve',route,'--suppress-connect-headers','-i',
                 '-H','Referer: '+referer,'-H','User-Agent: Mozilla/5.0']
        if deadline is not None:
            remaining=deadline-time.monotonic()
            if remaining<=0:raise StopWork()
            command.extend(['--max-time',str(remaining)])
        process=subprocess.Popen([*command,'--',address],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                                 **({'creationflags':subprocess.CREATE_NO_WINDOW} if os.name=='nt' else {}))
        response=_CurlMediaResponse(process,address,{})
        try:
            while True:
                status=process.stdout.readline(1024).split()
                if len(status)<2 or not status[0].startswith(b'HTTP/') or not status[1].isdigit():
                    raise ConnectionError('Provider media server did not respond')
                code=int(status[1]);headers=http.client.parse_headers(process.stdout)
                if not 100<=code<200:break
            if code in {301,302,303,307,308}:
                location=headers.get('Location')
                if not location:raise ValueError('Invalid provider redirect')
                address=custom_source_url(provider,urllib.parse.urljoin(address,location),kind='media')
                response.close()
                continue
            if hop and code==403:raise _RedirectedMediaDenied(address,code,'Redirected media denied',{},None)
            if not 200<=code<300:raise urllib.error.HTTPError(address,code,'Provider request failed',{},None)
            # curl prints HTTP/2 fields in lowercase. Preserve case-insensitive
            # lookup and combine duplicate values before checking for conflicts.
            response.headers={key.title():', '.join(headers.get_all(key)) for key in headers.keys()}
            if code==206 and not response.headers.get('Content-Range'):
                raise ValueError('Provider returned an incomplete byte range')
            return response
        except BaseException:
            response.close()
            raise
    raise ValueError('Too many provider redirects')


def _public_media_route(address):
    host=urllib.parse.urlsplit(address).hostname
    routes=[]
    for _,_,_,_,endpoint in socket.getaddrinfo(host,443,type=socket.SOCK_STREAM):
        ip=ipaddress.ip_address(endpoint[0])
        if (not ip.is_global or ip.is_multicast or ip.is_reserved or ip.is_loopback or ip.is_link_local
                or ip.version==6 and (ip.ipv4_mapped or ip.sixtofour or ip.teredo or ip in ipaddress.ip_network('64:ff9b::/96'))):
            raise ValueError('Media requires a publicly routable address')
        route=str(ip) if ip.version==4 else '['+str(ip)+']'
        if route not in routes:routes.append(route)
    if not routes:raise ValueError('No public media address')
    return host+':443:'+','.join(routes)


def _curl_source_open(address,*,validate,referer,timeout,headers=None,reuse_session=False,pin_media=False):
    # Independent adapter using the existing MIT curl_cffi dependency and its
    # maintained standard browser transport, with certificate verification on.
    from curl_cffi import requests
    options={'Referer':referer,**(headers or {})}
    state=getattr(_SOURCE_HTTP,'state',None) if reuse_session else None
    key=(urllib.parse.urlsplit(address).hostname,tuple(sorted(options.items())))
    if state and (state['key']!=key or time.monotonic()-state['last_used']>=_SOURCE_HTTP_IDLE_SECONDS):close_source_http();state=None
    def new_session(curl_options=None):
        return requests.Session(impersonate='chrome',http_version='v2',trust_env=False,headers=options,curl_options=curl_options or {})
    session=None if pin_media else state['session'] if state else new_session()
    if reuse_session:_SOURCE_HTTP.state={'key':key,'session':session,'last_used':time.monotonic()}
    response=None
    try:
        for _ in range(4):
            address=validate(address)
            if pin_media:
                from curl_cffi import CurlOpt
                if session is not None:
                    session.close()
                    session=None
                session=new_session({CurlOpt.RESOLVE:[_public_media_route(address)],CurlOpt.PROXY:''})
            response=session.get(address,allow_redirects=False,stream=True,timeout=timeout)
            if response.status_code in {301,302,303,307,308}:
                location=response.headers.get('Location')
                if not location:raise ValueError('Invalid provider redirect')
                address=validate(urllib.parse.urljoin(address,location))
                response.close();response=None
                continue
            if not 200<=response.status_code<300:
                raise urllib.error.HTTPError(address,response.status_code,'Provider request failed',{},None)
            validate(response.url)
            return _SourceResponse(session,response,close_session=not reuse_session)
        raise ValueError('Too many provider redirects')
    except Exception:
        if response is not None:
            try:response.close()
            except Exception:pass
        _discard_source_http(session)
        raise


_HQ_TRANSPORT = threading.local()


def _hq_document_url(address,kind):
    if kind=='embed':return _hq_embed_url(address)
    path=urllib.parse.urlsplit(address).path
    # The site's Random feed may normally redirect to a detail document.
    return custom_source_url('HQPorner',address,kind='detail' if CUSTOM_SOURCE_SITES['HQPorner']['detail'].fullmatch(path) else kind)


def _hq_check_document(soup):
    title=soup.select_one('title')
    text=title.get_text(' ',strip=True) if title else ''
    content=bool(soup.select_one('h3.meta-data-title a,a[href*="/category/"],#playerWrapper,.videoWrapper,a[href*=".mp4"]'))
    if _custom_is_challenge(text,str(soup)[:100000],content):
        raise ValueError('Provider access challenge; automatic browsing is disabled')
    return soup


def _hq_html(address,*,kind='listing',cancel_check=None,deadline=None):
    """Use fast HTTP first; retain a successful ordinary Chrome fallback per host."""
    from curl_cffi.requests.exceptions import ConnectionError as CurlConnectionError, Timeout as CurlTimeout
    address=_hq_document_url(address,kind)
    if _custom_cancelled(cancel_check,deadline):raise StopWork()
    if not hasattr(_HQ_TRANSPORT,'routes'):_HQ_TRANSPORT.routes={}
    routes=_HQ_TRANSPORT.routes
    host=urllib.parse.urlsplit(address).hostname
    browser_ready=custom_playwright_available()
    prefer_browser=browser_ready and routes.get(host,0)>time.monotonic()
    def http(seconds=20):
        # Leave time for Chrome instead of spending the entire claim on HTTP
        # retries when both transports are installed.
        limit=min(deadline or float('inf'),time.monotonic()+seconds) if browser_ready else deadline
        try:return _hq_check_document(_hq_http_html(address,kind=kind,cancel_check=cancel_check,deadline=limit))
        except StopWork:
            if _custom_cancelled(cancel_check,deadline):raise
            raise TimeoutError('Provider HTTP transport budget expired') from None
    def browser():
        return _hq_rendered_html(address,kind=kind,cancel_check=cancel_check,deadline=deadline)
    if prefer_browser:
        try:return browser()
        except (StopWork,RemoteError):raise
        except Exception as browser_error:
            if isinstance(browser_error,urllib.error.HTTPError) and browser_error.code in {404,410,429}:raise
            # A broken browser session should not strand a now-working HTTP path.
            try:soup=http(30)
            except (StopWork,RemoteError):raise
            except Exception:raise browser_error from None
            routes.pop(host,None)
            return soup
    try:
        soup=http()
        routes.pop(host,None)
        return soup
    except StopWork:raise
    except Exception as error:
        denied=isinstance(error,urllib.error.HTTPError) and error.code==403
        challenge=isinstance(error,ValueError) and str(error) in {
            'Provider access challenge; automatic browsing is disabled',
            'Provider blocked this worker; no interactive verification is available'}
        unavailable=(isinstance(error,urllib.error.HTTPError) and error.code in {408,425,500,502,503,504}
                     or not isinstance(error,urllib.error.HTTPError)
                     and (isinstance(error,(CurlConnectionError,CurlTimeout,TimeoutError,ConnectionError,urllib.error.URLError)) or _curl_transient_failure(error)))
        if not browser_ready or not (denied or challenge or unavailable):raise
        if _custom_cancelled(cancel_check,deadline):raise StopWork()
    try:soup=browser()
    except (StopWork,RemoteError):raise
    except Exception:
        # A temporary HTTP timeout followed by a browser denial does not prove
        # HTTP is blocked. Recheck once with a fresh session and a fuller budget.
        if _custom_cancelled(cancel_check,deadline):raise StopWork() from None
        if not unavailable:raise
        close_source_http()
        soup=http(30)
        routes.pop(host,None)
        return soup
    # Reconsider HTTP after five minutes; never copy browser cookies into it.
    routes[host]=time.monotonic()+300
    return soup


def _hq_rendered_html(address,*,kind='listing',cancel_check=None,deadline=None):
    from bs4 import BeautifulSoup
    address=_hq_document_url(address,kind)
    if _custom_cancelled(cancel_check,deadline):raise StopWork()
    def budget():
        remaining=25000 if deadline is None else min(25000,int((deadline-time.monotonic())*1000))
        if remaining<=0 or _custom_cancelled(cancel_check,deadline):raise StopWork()
        return remaining
    with _source_browser('HQPorner',budget()) as state:
        context,page=state['context'],state['page']
        def route_request(route):
            parts=urllib.parse.urlsplit(route.request.url);host=(parts.hostname or '').lower()
            allowed=(host in CUSTOM_SOURCE_SITES['HQPorner']['hosts'] or host.endswith('.hqporner.com')
                     or host in {'mydaddy.cc','www.mydaddy.cc','challenges.cloudflare.com','static.cloudflareinsights.com'})
            # Cloudflare's ordinary checks may load images/fonts as well as JS.
            # Keep those resources on vetted hosts, while blocking movie bytes.
            if (parts.scheme=='https' and parts.port in (None,443) and allowed
                    and not parts.username and not parts.password and route.request.resource_type!='media'
                    and not re.search(r'\.mp4(?:/|$)',parts.path,re.I)):route.continue_()
            else:route.abort()
        context.route('**/*',route_request)
        response=_source_goto(page,address,timeout=budget())
        if response is None:raise ConnectionError('Provider navigation returned no response')
        selector=('a[href*=".mp4"]' if kind=='embed' else '#playerWrapper,.videoWrapper,h1' if kind=='detail'
                  else 'h3.meta-data-title a,a[href*="/category/"],a[href*="/actress/"]')
        _hq_wait_for_document(page,response,address,selector,cancel_check=cancel_check,deadline=deadline)
        if _custom_cancelled(cancel_check,deadline):raise StopWork()
        final=_hq_document_url(page.url,kind)
        html=_browser_page_read(page,'content',cancel_check=cancel_check,deadline=deadline)
        if len(html.encode('utf-8'))>2000000:raise ValueError('Provider response too large')
        soup=_hq_check_document(BeautifulSoup(html,'html.parser'))
        soup._flow_source_url=final
        return soup


def _hq_wait_for_document(page,response,address,selector,*,provider='HQPorner',cancel_check=None,deadline=None):
    """Allow normal automatic verification, without clicking or solving widgets."""
    from bs4 import BeautifulSoup
    from playwright.sync_api import TimeoutError as BrowserTimeout
    started=time.monotonic()
    while True:
        if _custom_cancelled(cancel_check,deadline):raise StopWork()
        remaining=min(60-(time.monotonic()-started),deadline-time.monotonic() if deadline is not None else 60)
        if remaining<=0:
            if _manual_source_verification(page,provider,selector,cancel_check=cancel_check,deadline=deadline):return
            _hq_check_document(BeautifulSoup(_browser_page_read(page,'content',cancel_check=cancel_check,deadline=deadline),'html.parser'))
            raise ValueError('Provider page did not render its source navigation')
        try:
            page.locator(selector).first.wait_for(state='attached',timeout=max(1,min(1000,int(remaining*1000))))
            if _custom_is_challenge(_browser_page_read(page,'title',cancel_check=cancel_check,deadline=deadline),_browser_page_read(page,'content',cancel_check=cancel_check,deadline=deadline)[:100000],True):
                page.wait_for_timeout(250)
                raise BrowserTimeout('Verification is still pending')
            return
        except BrowserTimeout:
            html=_browser_page_read(page,'content',cancel_check=cancel_check,deadline=deadline)
            challenge=_custom_is_challenge(_browser_page_read(page,'title',cancel_check=cancel_check,deadline=deadline),html,False)
            if not challenge and not 200<=response.status<300:
                raise urllib.error.HTTPError(address,response.status,'Provider page request failed',{},None) from None
            elapsed=time.monotonic()-started
            if (challenge and provider=='HQPorner' and elapsed>=12) or elapsed>=60 or not challenge and elapsed>=25:
                if challenge and _manual_source_verification(page,provider,selector,cancel_check=cancel_check,deadline=deadline):return
                _hq_check_document(BeautifulSoup(html,'html.parser'))
                raise ValueError('Provider page did not render its source navigation') from None


def _hq_http_html(address,*,kind='listing',cancel_check=None,deadline=None):
    from curl_cffi.requests.exceptions import RequestException, ConnectionError as CurlConnectionError, Timeout as CurlTimeout
    # Retry only transient GET failures. Access denials and validation errors
    # must go back to the caller without repeatedly hitting the source.
    for attempt in range(4):
        try:
            return _hq_read_html(address,kind=kind,cancel_check=cancel_check,deadline=deadline)
        except (urllib.error.HTTPError, RequestException, TimeoutError, ConnectionError) as error:
            if isinstance(error,RequestException):close_source_http()
            if isinstance(error,RequestException) and not (isinstance(error,(CurlConnectionError,CurlTimeout)) or _curl_transient_failure(error)):raise
            if isinstance(error,urllib.error.HTTPError) and error.code not in {408,425,500,502,503,504}:
                raise
            delay=2**attempt
            if attempt==3 or deadline is not None and time.monotonic()+delay>=deadline:
                raise
            close_source_http()
            for _ in range(10*delay):
                if _custom_cancelled(cancel_check,deadline):raise StopWork()
                time.sleep(.1)


def _hq_read_html(address,*,kind='listing',cancel_check=None,deadline=None):
    from bs4 import BeautifulSoup
    timeout=20 if deadline is None else min(20,deadline-time.monotonic())
    if timeout<=0 or _custom_cancelled(cancel_check,deadline):raise StopWork()
    with _hq_open(address,kind=kind,timeout=timeout) as response:
        parts,size=[],0
        while True:
            if _custom_cancelled(cancel_check,deadline):raise StopWork()
            chunk=response.read1(1024*1024)
            if not chunk:break
            size+=len(chunk)
            if size>2000000:raise ValueError('Provider response too large')
            parts.append(chunk)
        soup=BeautifulSoup(b''.join(parts).decode('utf-8'),'html.parser')
        soup._flow_source_url=response.geturl()
        return soup


def _custom_fetch_html(provider, url, *, kind='listing', form=None, cancel_check=None, deadline=None):
    try:
        return _custom_fetch_once(provider,url,kind=kind,form=form,cancel_check=cancel_check,deadline=deadline)
    except urllib.error.HTTPError as error:
        if provider in _CATALOG and error.code in (403,503) and not form and custom_playwright_available():
            return _custom_rendered_html(provider,url,kind=kind,cancel_check=cancel_check,deadline=deadline)
        # One more GET for a transient browser error. Never replay forms,
        # challenges, denials, throttles, or the HQ adapter's own retries.
        if provider=='HQPorner' or form is not None or error.code not in {502,503,504}:raise
        if error.headers and error.headers.get('Retry-After'):raise
        if deadline is not None and deadline-time.monotonic()<28:raise
    for _ in range(20):
        if _custom_cancelled(cancel_check,deadline):raise StopWork()
        time.sleep(.1)
    return _custom_fetch_once(provider,url,kind=kind,form=form,cancel_check=cancel_check,deadline=deadline)


def _custom_fetch_once(provider, url, *, kind='listing', form=None, cancel_check=None, deadline=None):
    config = CUSTOM_SOURCE_SITES.get(provider)
    if not config:
        raise ValueError('Unsupported source provider')
    address = custom_source_url(provider, url, kind=kind)
    # These four adapters follow the reference preview's rendered Chrome path.
    # Falling back to urllib changes the protocol (and often returns a 403),
    # hiding a missing runtime behind a misleading source-site error.
    if provider in {'JOSPorn','JoysPorn','RexPorn','FullPorn'} and not custom_playwright_available():
        raise ValueError('The standard Playwright browser runtime is not installed')
    if _custom_cancelled(cancel_check, deadline):
        raise StopWork()
    parts = urllib.parse.urlsplit(address)
    hosts = set(config['hosts'])
    timeout = 12
    if deadline is not None:
        timeout = min(timeout, deadline - time.monotonic())
    if timeout <= 0:
        raise StopWork()
    # A modest per-host gap prevents a fast sequence of category/page requests
    # from turning into an accidental scrape burst.
    with _CUSTOM_REQUEST_LOCK:
        prior = _CUSTOM_REQUEST_LAST.get(parts.hostname, 0)
        delay = prior + _CUSTOM_REQUEST_GAP - time.monotonic()
        if delay > 0:
            end = time.monotonic() + delay
            while time.monotonic() < end:
                if _custom_cancelled(cancel_check, deadline):
                    raise StopWork()
                time.sleep(min(.05, end - time.monotonic()))
        if _custom_cancelled(cancel_check, deadline):
            raise StopWork()
        remaining = timeout if deadline is None else min(timeout, deadline - time.monotonic())
        if remaining <= 0:
            raise StopWork()
        soup = (_hq_html(address,kind=kind,cancel_check=cancel_check,deadline=deadline) if provider=='HQPorner' else
                _jos_rendered_html(address, cancel_check=cancel_check, deadline=deadline) if provider == 'JOSPorn'
                else _custom_rendered_html(provider,address,kind=kind,form=form,cancel_check=cancel_check,deadline=deadline)
                if provider in {'JoysPorn','RexPorn','FullPorn','JAVGuru'}
                else public_html(address, allowed_hosts=hosts, timeout=max(.2, remaining), form=form))
        _CUSTOM_REQUEST_LAST[parts.hostname] = time.monotonic()
    if _custom_cancelled(cancel_check, deadline):
        raise StopWork()
    encoding = (getattr(soup, 'original_encoding', None) or 'utf-8').lower().replace('_', '-')
    if encoding not in config['encodings']:
        raise ValueError('Provider page uses an unsupported text encoding')
    title = soup.select_one('title')
    title_text = title.get_text(' ', strip=True).casefold() if title else ''
    page_text = soup.get_text(' ', strip=True)[:20000].casefold()
    has_content = bool(soup.select_one('.video_c, .leftsidec, video source, #leftcategories a, h1, .categories-list'))
    if provider in _CATALOG:
        has_content=has_content or bool(soup.select_one('article, iframe[src*="/player/"], .ml-item, .short-story, .item, a[href*="/watch/"], a[href*="/video/"], a[href*="/category/"]'))
    if _custom_is_challenge(title_text, str(soup)[:100000], has_content):
        if provider in _CATALOG and not form and provider!='JAVGuru' and custom_playwright_available():
            return _custom_rendered_html(provider,address,kind=kind,cancel_check=cancel_check,deadline=deadline)
        raise ValueError('Provider access challenge; automatic browsing is disabled')
    if '\ufffd' in (title.get_text(' ', strip=True) if title else ''):
        raise ValueError('Provider page text could not be decoded safely')
    return soup


def _guru_document(page,*,cancel_check=None,deadline=None):
    # A challenge may itself have links and a heading. Wait for the actual
    # catalog before handing the document to any parser.
    selector='a[href] >> nth=6'
    limits=dict(cancel_check=cancel_check,deadline=deadline)
    started=time.monotonic()
    while True:
        title=_browser_page_read(page,'title',**limits)
        html=_browser_page_read(page,'content',**limits)
        ready=bool(page.locator(selector).count())
        challenge=_custom_is_challenge(title,html[:100000],ready)
        if ready and not challenge:
            return
        if time.monotonic()-started>=12:
            if not challenge:raise ValueError('Provider page did not render its source navigation')
            if not _manual_source_verification(page,'JAVGuru',selector,**limits):
                raise ValueError('Provider access challenge; automatic browsing is disabled')
            return
        page.wait_for_timeout(250)


def _custom_rendered_html(provider,address,*,kind='listing',form=None,cancel_check=None,deadline=None):
    """Read the source's normal rendered catalog/form, without access-token tricks."""
    from bs4 import BeautifulSoup
    from playwright.sync_api import TimeoutError as BrowserTimeout
    config=CUSTOM_SOURCE_SITES[provider]
    selectors={
        'JoysPorn':'a[href*="/view/"],a[href*="/cat/"],#dlink',
        'RexPorn':'a[href*="/watch/"],.leftsidec a,#download',
        'FullPorn':'a[href*="/videos/"],a[href*="/categories/"],video source',
    }
    # A detail page's navigation can render before its media controls. The
    # reference waits for the detail source/control before inspecting qualities.
    selectors.update({key:'a[href]' for key in _CATALOG})
    selector = 'source[src]' if kind=='player' else ('video source' if provider=='FullPorn' else config['button']) if kind=='detail' else selectors[provider]
    timeout=min(25000,max(1,int((deadline-time.monotonic())*1000))) if deadline else 25000
    if _custom_cancelled(cancel_check,deadline):raise StopWork()
    with _source_browser(provider,timeout) as state:
        context,page=state['context'],state['page']
        def route_request(route):
            parsed=urllib.parse.urlsplit(route.request.url)
            if (parsed.scheme=='https' and parsed.port in (None,443) and parsed.hostname in config['hosts']|config['script_hosts']|{'challenges.cloudflare.com'}
                    and route.request.resource_type!='media' and (parsed.hostname=='challenges.cloudflare.com' or route.request.resource_type not in {'image','font'})):route.continue_()
            else:route.abort()
        context.route('**/*',route_request)
        response=_source_goto(page,config['root'] if form else address,timeout=timeout)
        if form:
            if provider!='JoysPorn' or not isinstance(form.get('story'),str):raise ValueError('Unsupported source search form')
            search=page.locator('[name="story"]').first
            search.fill(form['story'],timeout=timeout)
            with page.expect_navigation(wait_until='domcontentloaded',timeout=timeout) as submitted:
                search.evaluate('element => element.form.requestSubmit()')
            response=submitted.value
            # Joy uses an ordinary POST-backed pagination control, not a URL.
            target_page=form.get('_flowPage',1)
            current_page=1
            while current_page<target_page:
                if _custom_cancelled(cancel_check,deadline):raise StopWork()
                custom_source_url(provider,page.url,kind='listing')
                choices=page.locator('a[onclick*="list_submit("]')
                available={}
                for i in range(min(100,choices.count())):
                    link=choices.nth(i)
                    number=_joy_page_number(link.get_attribute('onclick'),link.inner_text())
                    if number and current_page<number<=target_page:available[number]=link
                if not available:raise ValueError('Provider search pagination continuation is unavailable')
                current_page=max(available)
                with page.expect_navigation(wait_until='domcontentloaded',timeout=timeout) as nav:
                    available[current_page].click(timeout=timeout)
                response=nav.value
        if response is None:raise ConnectionError('Provider navigation returned no response')
        try:
            if provider=='JAVGuru':
                _guru_document(page,cancel_check=cancel_check,deadline=deadline)
            else:page.locator(selector).first.wait_for(state='attached',timeout=timeout)
        except BrowserTimeout:
            if _custom_is_challenge(page.title(),page.content()[:100000],False):
                if not _manual_source_verification(page,provider,selector,cancel_check=cancel_check,deadline=deadline):raise ValueError('Provider access challenge; automatic browsing is disabled') from None
            else:
                if not 200<=response.status<300:raise urllib.error.HTTPError(address,response.status,'Provider page request failed',{},None) from None
                raise ValueError('Provider page did not render its source navigation') from None
        if _custom_cancelled(cancel_check,deadline):raise StopWork()
        custom_source_url(provider,page.url,kind=kind)
        html=page.content()
        if len(html.encode('utf-8'))>2000000:raise ValueError('Provider response too large')
        soup=BeautifulSoup(html,'html.parser');soup._flow_source_url=page.url
        return soup


def _custom_categories(provider, *, cancel_check=None, deadline=None):
    if provider in _CATALOG:
        url=urllib.parse.urljoin(CUSTOM_SOURCE_SITES[provider]['root'],_CATALOG[provider][2])
    elif provider == 'HQPorner':
        url = 'https://hqporner.com/categories'
    elif provider == 'JOSPorn':
        url = 'https://josporn.club/'
    elif provider == 'JoysPorn':
        url = 'https://joysporn.com/ilisting.html'
    elif provider == 'RexPorn':
        url = 'https://rexporn.pro/'
    elif provider == 'FullPorn':
        url = 'https://www.fullporn.to/categories/'
    else:
        raise ValueError('Unsupported source provider')
    soup = _custom_fetch_html(provider, url, kind='listing', cancel_check=cancel_check, deadline=deadline)
    found = {}
    if provider == 'HQPorner':
        anchors = soup.select('h3 a[href]')
        pattern = re.compile(r'^/category/([a-z0-9_-]+)/?$')
    elif provider == 'JOSPorn':
        anchors = soup.select('#leftcategories a[href]')
        pattern = re.compile(r'^/([a-z][a-z0-9-]+)/?$')
    elif provider == 'JoysPorn':
        anchors = soup.select('a[href]')
        pattern = re.compile(r'^/cat/([0-9]+)/?$')
    elif provider == 'RexPorn':
        anchors = soup.select('.leftsidec a[href]')
        pattern = re.compile(r'^/([a-z0-9-]+)/?$')
    else:
        anchors = soup.select('a[href]')
        pattern = re.compile(r'^/categories/([a-z0-9-]+)/?$')
    base = CUSTOM_SOURCE_SITES[provider]['root']
    for anchor in anchors:
        href = anchor.get('href') or ''
        try:
            absolute = urllib.parse.urljoin(base, href)
            _, path = _custom_path(absolute)
            match = _catalog_category(provider,path) if provider in _CATALOG else pattern.fullmatch(path)
            if not match:
                continue
            custom_source_url(provider, absolute, kind='listing')
        except (TypeError, ValueError):
            continue
        label = bounded_text(anchor.get('title') or anchor.get_text(' ', strip=True) or (anchor.find('img') or {}).get('alt',''), 100).strip()
        if not label:
            continue
        slug = match.group(1).casefold()
        identity = 'category:' + slug
        found[identity] = {'id': identity, 'name': label, 'url': absolute}
    return sorted(found.values(), key=lambda item: (item['name'].casefold(), item['id']))


def _custom_base(provider, category, query, category_url=None):
    root = CUSTOM_SOURCE_SITES[provider]['root']
    form = None
    if provider=='HQPorner' and (category=='feed:performer' or category.startswith('performer:')):
        value=category[len('performer:'):] if category.startswith('performer:') else query.strip()
        if category.startswith('performer:'):
            slug=value
        elif re.match(r'https?://',value,re.I):
            parts,path=_custom_path(value)
            match=re.fullmatch(r'/actress/([A-Za-z0-9_-]{1,120})/?',path)
            if parts.scheme!='https' or parts.hostname not in CUSTOM_SOURCE_SITES[provider]['hosts'] or parts.username or parts.password or parts.port not in (None,443) or parts.query or parts.fragment or not match:raise ValueError('Invalid provider performer target')
            slug=match.group(1)
        else:slug=re.sub(r'\s+','-',value.lower())
        if not re.fullmatch(r'[A-Za-z0-9_-]{1,120}',slug):raise ValueError('Invalid provider performer target')
        return root+'actress/'+slug,None
    if category.startswith('category:'):
        if not category_url:
            raise ValueError('A verified category URL is required')
        return custom_source_url(provider, category_url, kind='listing'), None
    if query:
        if provider == 'HQPorner': return root+'?q='+urllib.parse.quote(query,safe=''),None
        if provider == 'JOSPorn':
            return root + 'search/?text=' + urllib.parse.quote(query, safe=''), None
        if provider == 'JoysPorn':
            return root, {'story': query, 'do': 'search', 'subaction': 'search'}
        if provider == 'RexPorn':
            return root + 'videos/search/?query=' + urllib.parse.quote(query, safe=''), None
        if provider == 'FullPorn':
            return root + 'search/?q=' + urllib.parse.quote(query, safe=''), None
        raise ValueError('Search is unavailable for this source')
    feeds = {
        'HQPorner': {'feed:latest':root,'feed:top-all':root+'top/','feed:top-week':root+'top/week','feed:top-month':root+'top/month','feed:random':root+'random-porn','feed:brazzers':root+'studio/free-brazzers-videos'},
        'JOSPorn': {'feed:latest': root, 'feed:popular': root + 'most-popular-xxx/', 'feed:top-rated': root + 'top-rated-xxx/'},
        'JoysPorn': {'feed:latest': root, 'feed:popular': root + 'apapu/', 'feed:top-rated': root + 'viewsing/'},
        'RexPorn': {'feed:latest': root, 'feed:popular': root + 'most-popular', 'feed:top-rated': root + 'top-rated'},
        'FullPorn': {'feed:latest': root, 'feed:popular': root + 'most-popular/', 'feed:top-rated': root + 'top-rated/'},
    }
    if category not in feeds.get(provider, {}):
        raise ValueError('Unknown source category')
    return feeds[provider][category], form


def _custom_page_url(provider, base, page):
    if page == 1:
        return base
    parts, path = _custom_path(base)
    if provider == 'HQPorner':
        if path=='/' and not parts.query:
            return urllib.parse.urlunsplit((parts.scheme,parts.netloc,'/hdporn/'+str(page),'',''))
        if path=='/':
            params=urllib.parse.parse_qs(parts.query);params['p']=[str(page)]
            return urllib.parse.urlunsplit((parts.scheme,parts.netloc,path,urllib.parse.urlencode(params,doseq=True),''))
        return urllib.parse.urlunsplit((parts.scheme,parts.netloc,path.rstrip('/')+'/'+str(page),parts.query,''))
    if provider == 'JOSPorn':
        base_path = path.rstrip('/') or '/latest-updates-video'
        return urllib.parse.urlunsplit((parts.scheme,parts.netloc,base_path+'/page/'+str(page)+'/',parts.query,''))
    if provider == 'JoysPorn':
        base_path = path.rstrip('/')
        if base_path == '':
            base_path = '/latest'
        return urllib.parse.urlunsplit((parts.scheme, parts.netloc, base_path + '/page/' + str(page) + '/', '', ''))
    if provider == 'RexPorn':
        return urllib.parse.urlunsplit((parts.scheme, parts.netloc, path.rstrip('/') + '/page-' + str(page) + '.html', parts.query, ''))
    if provider == 'FullPorn':
        if path == '/':
            base_path = '/latest-updates'
        else:
            base_path = path.rstrip('/')
        return urllib.parse.urlunsplit((parts.scheme, parts.netloc, base_path + '/' + str(page) + '/', parts.query, ''))
    raise ValueError('Provider pagination is unavailable')


def _hq_video_rows(soup,base_url):
    result={}
    for card in soup.select('div[class~="6u"]'):
        anchor=card.select_one('h3.meta-data-title a[href]')
        if not anchor:continue
        try:url=custom_source_url('HQPorner',urllib.parse.urljoin(base_url,anchor.get('href','')))
        except ValueError:continue
        title=bounded_text(anchor.get_text(' ',strip=True),200)
        if not title:continue
        image=card.select_one('img')
        thumbnail=urllib.parse.urljoin(base_url,(image.get('data-src') or image.get('src') or '') if image else '')
        try:
            parsed,_=_custom_path(thumbnail)
            if (parsed.scheme!='https' or parsed.hostname not in {'hqporner.com','www.hqporner.com','fastporndelivery.hqporner.com'}
                    or parsed.port not in (None,443) or parsed.username or parsed.password):thumbnail=''
        except ValueError:thumbnail=''
        length=card.select_one('.fa-clock-o')
        date=card.select_one('time[datetime]')
        result[url]={'url':url,'title':title,'thumbnail':thumbnail,'duration':bounded_text(length.get_text(' ',strip=True),64) if length else '',
                     'referenceCode':'','publishedAt':parse_date(date.get('datetime')) if date else None}
    return list(result.values())


def _hq_random_rows(soup,base_url,*,cancel_check=None,deadline=None):
    rows={}
    for anchor in soup.select('a.image.featured.non-overlay.atfib[href]'):
        try:url=custom_source_url('HQPorner',urllib.parse.urljoin(base_url,anchor.get('href','')))
        except ValueError:continue
        if url in rows:continue
        if _custom_cancelled(cancel_check,deadline):raise StopWork()
        detail=_custom_detail('HQPorner',url,cancel_check=cancel_check,deadline=deadline)
        title=detail.select_one('h1')
        if not title:continue
        duration=detail.select_one('li.fa-clock-o')
        image=detail.select_one('meta[property="og:image"]')
        thumbnail=image.get('content','') if image else ''
        try:
            parsed,_=_custom_path(thumbnail)
            if parsed.scheme!='https' or parsed.hostname not in {'hqporner.com','fastporndelivery.hqporner.com'} or parsed.username or parsed.password or parsed.port not in (None,443):thumbnail=''
        except ValueError:thumbnail=''
        date=detail.select_one('li.fa-calendar')
        published=hq_date_label(date.get_text(' ',strip=True),time.time()) if date else None
        if published is not None and 0<=published<=time.time()+86400:
            if len(_HQ_PUBLICATION_DATES)>=1000:_HQ_PUBLICATION_DATES.pop(next(iter(_HQ_PUBLICATION_DATES)))
            _HQ_PUBLICATION_DATES[url]=published
        else:published=None
        rows[url]={'url':url,'title':bounded_text(title.get_text(' ',strip=True),200),'thumbnail':thumbnail,
                   'duration':bounded_text(duration.get_text(' ',strip=True),64) if duration else '',
                   'publishedAt':published,'referenceCode':''}
    return list(rows.values())


def _custom_video_rows(provider, soup, base_url):
    if provider == 'HQPorner': return _hq_video_rows(soup,base_url)
    if provider == 'JOSPorn':
        pattern = re.compile(r'^/videos/[0-9]+(?:-[a-z0-9-]+)?/?$')
        image_hosts = {'josporn.club','www.josporn.club','josporn.red','vid.josporn.red'}
    elif provider == 'JoysPorn':
        pattern = re.compile(r'^/view/[0-9]+/?$')
        image_hosts = {'joysporn.com', 'www.joysporn.com', 'img.joysporn.com'}
    elif provider == 'RexPorn':
        pattern = re.compile(r'^/watch/[0-9]+/?$')
        image_hosts = {'rexporn.pro', 'www.rexporn.pro'}
    elif provider == 'FullPorn':
        pattern = re.compile(r'^/videos/[0-9]+/[a-z0-9-]+/?$')
        image_hosts = {'www.fullporn.to', 'img.fullporn.to'}
    else:
        raise ValueError('Unsupported source provider')
    result = {}
    for anchor in soup.select('a[href]'):
        href = anchor.get('href') or ''
        try:
            absolute = urllib.parse.urljoin(base_url, href)
            _, path = _custom_path(absolute)
            if not pattern.fullmatch(path):
                continue
            absolute = custom_source_url(provider, absolute, kind='detail')
        except (TypeError, ValueError):
            continue
        image = anchor.select_one('img')
        if image is None:
            continue
        card = anchor
        for parent in anchor.parents:
            if getattr(parent, 'name', None) in {'article', 'div', 'li'}:
                card = parent
                if parent.get('class'):
                    break
        if provider == 'JoysPorn':
            card = anchor.find_parent('div', class_='video_c') or card
        title = (anchor.get('title') or image.get('alt') or '')
        if not title:
            title_node = card.select_one('.ftitle, h2, h3')
            title = title_node.get_text(' ', strip=True) if title_node else anchor.get_text(' ', strip=True)
        title = bounded_text(title, 200).strip()
        if not title:
            continue
        thumbnail = image.get('data-src') or image.get('data-original') or image.get('src') or ''
        try:
            thumbnail = urllib.parse.urljoin(base_url, thumbnail)
            parsed_thumbnail, _ = _custom_path(thumbnail)
            if (parsed_thumbnail.scheme != 'https' or parsed_thumbnail.username or parsed_thumbnail.password
                    or parsed_thumbnail.port not in (None, 443) or parsed_thumbnail.hostname not in image_hosts):
                thumbnail = ''
        except (TypeError, ValueError):
            thumbnail = ''
        card_text = card.get_text(' ', strip=True)
        duration_match = re.search(r'(?<!\d)(?:(\d{1,2}):)?([0-5]?\d):([0-5]\d)(?!\d)', card_text)
        duration = ':'.join(part for part in duration_match.groups() if part is not None) if duration_match else ''
        published = _source_publication_marker(card)
        key = absolute
        result[key] = {'url': absolute, 'title': title, 'thumbnail': thumbnail,
                       'duration': bounded_text(duration, 64), 'referenceCode': '',
                       'publishedAt': published}
    return list(result.values())


def _joy_page_number(handler, label):
    match = re.fullmatch(r'\s*(?:javascript:)?list_submit\(([1-9][0-9]{0,4})\);?\s*(?:return\(false\);?)?\s*',handler or '')
    return int(match[1]) if match and match[1]==label.strip() else None


def _source_page_link(provider, soup, base, number):
    # JOS header links point at other feeds, even during search.
    for anchor in soup.select('a[href]'):
        if anchor.find_parent('header') is not None:
            continue
        href=anchor.get('href','')
        if not href or href.startswith('#'):
            continue
        try:
            candidate=custom_source_url(provider,urllib.parse.urljoin(base,href),kind='listing')
            parts,path=_custom_path(candidate)
            if urllib.parse.urlsplit(base).hostname!=parts.hostname:
                continue
            if provider in {'JOSPorn','JoysPorn'}:
                match=re.search(r'/page[/-]([0-9]+)/?$',path)
            elif provider=='RexPorn':
                match=re.search(r'(?:/page-|/videos/search/)([0-9]+)(?:\.html)?/?$',path)
            else:
                match=re.search(r'/([0-9]+)/?$',path)
            if match and int(match[1])==number:return candidate
        except (TypeError,ValueError):
            continue
    return None


def _custom_has_next(provider, soup, base, page):
    next_page = page + 1
    if provider != 'HQPorner':
        if provider=='JoysPorn' and any(_joy_page_number(a.get('onclick'),a.get_text(strip=True))==next_page
                                         for a in soup.select('a[onclick]')):
            return True
        return _source_page_link(provider,soup,base,next_page) is not None
    for anchor in soup.select('a[href]'):
        href = anchor.get('href') or ''
        text = anchor.get_text(' ', strip=True).casefold()
        try:
            absolute = urllib.parse.urljoin(base, href)
            _, path = _custom_path(absolute)
        except (TypeError, ValueError):
            continue
        if provider=='HQPorner':
            params=urllib.parse.parse_qs(urllib.parse.urlsplit(absolute).query)
            number=params.get('p',[''])[0]
            match=re.search(r'/([0-9]+)/?$',path)
            if number.isdigit() and int(number)==next_page:
                try:custom_source_url(provider,absolute,kind='listing');return True
                except ValueError:pass
        if match and int(match.group(1)) == next_page:
            try:
                custom_source_url(provider, absolute, kind='listing')
                return True
            except ValueError:
                pass
        if ('next' in (anchor.get('rel') or []) or text in {'next', 'next »', '» next', '›'}):
            try:
                custom_source_url(provider, absolute, kind='listing')
                return True
            except ValueError:
                pass
    return False


def _full_quality_sources(provider, page_url, soup):
    if provider != 'FullPorn':
        return []
    sources = {}
    for node in soup.select('video source[src]'):
        label = node.get('label') or node.get('data-label') or ''
        match = re.fullmatch(r'\s*(\d{3,4})p\s*', str(label), re.I)
        if not match or (node.get('type') or '').lower() not in {'video/mp4', 'application/mp4'}:
            continue
        absolute = urllib.parse.urljoin(page_url, node.get('src', ''))
        try:
            absolute = custom_source_url('FullPorn', absolute, kind='media')
        except (TypeError, ValueError):
            continue
        quality = match.group(1)
        sources.setdefault(quality, absolute)
    return sources


def _hq_quality_sources(soup,page_url,*,cancel_check=None,deadline=None):
    iframe=soup.select_one('#playerWrapper iframe[src],.videoWrapper iframe[src]')
    address=urllib.parse.urljoin(page_url,iframe.get('src','')) if iframe else ''
    if not address or urllib.parse.urlsplit(address).hostname in CUSTOM_SOURCE_SITES['HQPorner']['hosts']:
        match=re.search(r"/blocks/(?:alt|native)player[.]php[?]i=//([^'\"\s<>]+)",str(soup))
        address='https://'+match.group(1) if match else ''
    if address.startswith('http://'):raise ValueError('Insecure provider embed URL')
    embed=_hq_html(_hq_embed_url(address),kind='embed',cancel_check=cancel_check,deadline=deadline)
    addresses=[node.get('href','') for node in embed.select('a[href]')]
    addresses+=re.findall(r"href\s*=\s*['\"]((?:https?:)?//[^'\"<>\s]+[.]mp4(?:[?][^'\"<>\s]*)?)['\"]",str(embed),re.I)
    sources={}
    for item in addresses:
        try:
            url=custom_source_url('HQPorner',urllib.parse.urljoin(address,item),kind='media')
            match=re.search(r'([0-9]{3,4})[.]mp4$',urllib.parse.urlsplit(url).path)
            if match:sources.setdefault(match.group(1),url)
        except ValueError:continue
    return sources


def custom_playwright_available():
    """Opt in only when a runner image has explicitly provisioned Playwright."""
    if os.environ.get('FLOW_CUSTOM_PLAYWRIGHT_ENABLED') != '1':
        return False
    try:
        from playwright.sync_api import sync_playwright  # noqa: F401
    except ImportError:
        return False
    return True


def _source_choice(page,provider,captured,*,quality=None,inspect_only=False,cancel_check=None,deadline=None):
    config=CUSTOM_SOURCE_SITES[provider]
    selector='#download_v [data-c]' if provider=='RexPorn' else '#loadlinks [data-c]'
    def stopped():
        if _custom_cancelled(cancel_check,deadline): raise StopWork()
    stopped()
    captured['phase']='bootstrap';captured['bootstrap'].clear()
    page.locator(config['button']).first.click(timeout=5000)
    choices=page.locator(selector)
    # Enumerate even when the bootstrap click already requested the default.
    try:choices.first.wait_for(state='visible',timeout=3000)
    except Exception:pass
    visible={}
    for index in range(min(choices.count(),32)):
        stopped()
        choice=choices.nth(index)
        if not choice.is_visible():continue
        match=re.search(r'(?<![0-9])([1-9][0-9]{2,3})(?:\s*p)?(?![0-9])',choice.inner_text(timeout=1000),re.I)
        if match:visible.setdefault(match.group(1),index)
    options=sorted(visible,key=int,reverse=True)
    def wait_for(phase):
        until=time.monotonic()+8
        if deadline is not None:until=min(until,deadline)
        first_at=None
        while time.monotonic()<until:
            stopped()
            urls=captured[phase]
            if len(urls)>1:raise ValueError('Provider exposed ambiguous media requests')
            if urls:
                if first_at is None:first_at=time.monotonic()
                if time.monotonic()-first_at>=.35:return urls[0]
            page.wait_for_timeout(100)
        raise ValueError('Provider default download did not expose a direct media request')
    if inspect_only:
        if options:return {'options':options}
        try:wait_for('bootstrap')
        except ValueError:return {'options':[]}
        return {'options':['provider-default']}
    if quality=='provider-default' and captured['bootstrap']:
        return {'options':options or ['provider-default'],'quality':'provider-default','url':wait_for('bootstrap')}
    if options:
        selected=options[-1] if quality=='lowest' else options[0] if quality in {'highest','provider-default'} else quality
        if selected not in visible:raise ValueError('Requested provider quality is not available on the current detail page')
        captured['phase']='selected';captured['selected'].clear()
        choices.nth(visible[selected]).click(timeout=5000)
        return {'options':options,'quality':selected,'url':wait_for('selected')}
    if quality not in {'highest','lowest','provider-default'}:
        raise ValueError('Requested provider quality is not available on the current detail page')
    return {'options':['provider-default'],'quality':'provider-default','url':wait_for('bootstrap')}


def _playwright_provider_source(provider,page_url,*,quality=None,inspect_only=False,cancel_check=None,deadline=None):
    config=CUSTOM_SOURCE_SITES.get(provider)
    if provider not in {'JoysPorn','RexPorn'} or not config or not config['button']:
        raise ValueError('Provider default download is unavailable')
    if not custom_playwright_available():
        raise ValueError('Provider default download is not enabled on this runner')
    if _custom_cancelled(cancel_check,deadline):raise StopWork()
    timeout=12000 if deadline is None else min(12000,max(1,int((deadline-time.monotonic())*1000)))
    captured={'phase':'inactive','bootstrap':[],'selected':[]}
    with _source_browser(provider,timeout) as state:
        context,page=state['context'],state['page']
        def filter_request(route):
            request=route.request
            try:
                parsed=urllib.parse.urlsplit(request.url);host=(parsed.hostname or '').lower()
                if re.search(r'\.mp4(?:/|$)',parsed.path,re.I):
                    url=custom_source_url(provider,request.url,kind='media')
                    if captured['phase'] in {'bootstrap','selected'}:
                        targets=captured[captured['phase']]
                        if url not in targets:targets.append(url)
                    route.abort();return
                if (parsed.scheme=='https' and parsed.port in (None,443)
                        and host in config['hosts'] | config['script_hosts'] | {'challenges.cloudflare.com'} and request.resource_type!='media'):
                    route.continue_();return
            except (TypeError,ValueError):pass
            route.abort()
        context.route('**/*',filter_request)
        response=_source_goto(page,page_url,timeout=timeout)
        if response is None:raise ValueError('Provider detail page was not available')
        try:page.locator(config['button']).first.wait_for(state='visible',timeout=timeout)
        except Exception:pass
        title=page.title().casefold();control=page.locator(config['button']).first
        if _custom_is_challenge(title,page.content()[:100000],control.count()>0):
            if not _manual_source_verification(page,provider,config['button'],cancel_check=cancel_check,deadline=deadline):
                raise ValueError('Provider access challenge; automatic download is disabled')
        if not control.count() or not control.is_visible():
            if not 200<=response.status<300:
                raise urllib.error.HTTPError(page_url,response.status,'Provider page request failed',{},None)
            raise ValueError('Provider default download control is unavailable')
        return _source_choice(page,provider,captured,quality=quality,inspect_only=inspect_only,cancel_check=cancel_check,deadline=deadline)


def _custom_detail(provider, page_url, *, cancel_check=None, deadline=None):
    return _custom_fetch_html(provider, page_url, kind='detail', cancel_check=cancel_check, deadline=deadline)


_HQ_PUBLICATION_DATES={}


def _source_publication_marker(scope):
    # Never infer publication dates from copyright, script versions or URLs.
    for selector,attribute in (('[itemprop="uploadDate"]','content'),('[itemprop="datePublished"]','content'),
                               ('meta[property="video:release_date"]','content'),('meta[property="og:video:release_date"]','content'),
                               ('time[datetime]','datetime')):
        node=scope.select_one(selector)
        value=parse_date(node.get(attribute)) if node else None
        if value is not None and value>=0:return value
    return None


def hq_date_label(value,fetched_at):
    value=value.strip().casefold()
    day=datetime.fromtimestamp(fetched_at,timezone.utc).replace(hour=0,minute=0,second=0,microsecond=0)
    if value=='today':return int(day.timestamp())
    if value=='yesterday':return int((day-timedelta(days=1)).timestamp())
    relative=re.fullmatch(r'([0-9]{1,4}) (day|week|hour|minute)s? ago',value)
    if relative:
        count=int(relative.group(1));unit=relative.group(2)
        delta=timedelta(**{unit+'s':count})
        return int(((day if unit in {'day','week'} else datetime.fromtimestamp(fetched_at,timezone.utc))-delta).timestamp())
    for pattern in ['%d %B %Y','%d %b %Y','%B %d, %Y','%Y-%m-%d']:
        try:return int(datetime.strptime(value,pattern).replace(tzinfo=timezone.utc).timestamp())
        except ValueError:pass
    return None


def hq_publication_date(url,*,deadline=None):
    url=custom_source_url('HQPorner',url)
    if url in _HQ_PUBLICATION_DATES:return _HQ_PUBLICATION_DATES[url]
    page=_custom_detail('HQPorner',url,deadline=deadline)
    date=page.select_one('li.fa-calendar')
    result=hq_date_label(date.get_text(' ',strip=True),time.time()) if date else None
    if result is not None and 0<=result<=time.time()+86400:
        if len(_HQ_PUBLICATION_DATES)>=1000:_HQ_PUBLICATION_DATES.pop(next(iter(_HQ_PUBLICATION_DATES)))
        _HQ_PUBLICATION_DATES[url]=result
    return result


def _custom_metadata_detail(provider, page_url, *, detail_soup=None, deadline=None):
    soup = detail_soup if detail_soup is not None else _custom_detail(provider, page_url, deadline=deadline)
    labels = soup.select('#info_v .rtt')
    if not labels:
        return soup
    # The public source displays these labels through an explicitly named
    # font. Verify its linked CSS, rather than fetching the same detail page
    # again in a browser or guessing names from source URL slugs.
    styles = [node.get_text() for node in soup.select('style')]
    hosts = CUSTOM_SOURCE_SITES[provider]['hosts']
    for node in soup.select('link[rel="stylesheet"][href]')[:8]:
        address = urllib.parse.urljoin(page_url,node.get('href',''))
        parts = urllib.parse.urlsplit(address)
        if (parts.scheme!='https' or parts.hostname not in hosts or parts.port not in (None,443)
                or parts.username or parts.password or parts.fragment or not parts.path.endswith('.css')):
            continue
        timeout=8 if deadline is None else min(8,deadline-time.monotonic())
        if timeout<=0: raise StopWork()
        styles.append(str(public_html(address,allowed_hosts=hosts,timeout=timeout)))
        if any(custom_display_font(css) for css in styles): break
    if not any(custom_display_font(css) for css in styles):
        raise ValueError('Provider metadata display font could not be verified')
    for label in labels:
        for part in list(label.find_all(string=True)):
            part.replace_with(custom_display_text(str(part),'Tahoma_ROT13'))
    return soup


def custom_display_font(css):
    return bool(re.search(r'(?:^|[},])\s*\.rtt(?:\s+a)?(?:\s*,\s*\.rtt(?:\s+a)?)*\s*\{[^{}]*font-family\s*:\s*[\"\']?Tahoma_ROT13[\"\']?\s*[;}]',css,re.I))


def custom_display_text(value,font):
    # Decode only the explicit public display font used on these source labels.
    return codecs.decode(value,'rot_13') if font=='Tahoma_ROT13' else value


def custom_source_metadata(provider, page_url, *, detail_soup=None, deadline=None):
    page_url = custom_source_url(provider,page_url,kind='detail')
    soup = _custom_metadata_detail(provider,page_url,detail_soup=detail_soup,deadline=deadline)
    return _page_fields(provider,page_url,soup)


_NATIVE_JAV = {
    'JableTV': {'jable.tv','fs1.app','jablet.com','jablet.tv'},
    'MissAV': {'missav.ws','missav.ai','missav.live','missav123.com'},
    'SupJav': {'supjav.com'},
}


def jav_source_page(address,host,timeout):
    from bs4 import BeautifulSoup
    try:return public_html(address,allowed_hosts={host},timeout=timeout)
    except urllib.error.HTTPError as error:
        provider=next((key for key,hosts in _NATIVE_JAV.items() if host.removeprefix('www.') in hosts),None)
        if error.code!=403 or not provider or not custom_playwright_available():raise
    deadline=min(time.monotonic()+20,_metadata_deadline.get() or float('inf'))
    try:result=_native_verified_response(provider,address,deadline=deadline)
    except StopWork:
        if time.monotonic()>=deadline:raise TimeoutError('Source metadata browser timed out') from None
        raise
    if result.url.rstrip('/')!=address.rstrip('/'):raise ValueError('Source detail address changed')
    return BeautifulSoup(result.text,'html.parser')


def native_jav_candidate(address,page,code):
    from bs4 import BeautifulSoup
    host=checked_url(address).hostname.removeprefix('www.')
    provider=next((key for key,hosts in _NATIVE_JAV.items() if host in hosts),None)
    if not provider or not page:return None
    identity=reference_from_source_record(address,str(page))
    if identity['status']!='verified' or identity['referenceCode']!=code:return None
    soup=BeautifulSoup(page,'html.parser') if isinstance(page,str) else page
    if not soup.select_one('h1,meta[property="og:title"],script[type="application/ld+json"]'):return None
    value=_page_fields(provider,address,soup)
    patch=value['patch']
    patch['referenceCode']=code
    return _publisher_candidate(value['provider'],code,address,patch,value['projectData'])


def guru_preview(address,soup,deadline):
    codes=set()
    for row in soup.select('.inside-article .infoleft li'):
        label,_,raw=row.get_text(' ',strip=True).partition(':')
        if label.lower().strip() in {'dvd id','id code','code','id'}:codes.add(raw.strip().upper())
    if len(codes)!=1:return None
    code=codes.pop()
    if not code or infer_reference_code(code)!=code:return None
    end=min(time.monotonic()+8,deadline-2 if deadline else float('inf'))
    token=_metadata_deadline.set(end)
    try:
        records=[javguru_metadata(code,str(soup),address)]
        for lookup in (javbus_metadata,jav321_metadata):
            if time.monotonic()>=end:break
            try:
                extra=lookup(code)
                if extra['referenceCode']==code:records.append(extra)
            except (StopWork,RemoteError):raise
            except Exception:continue
        cohort=release_cohort(code,records)
        if cohort['evidence']['status'] in ('ambiguous','unavailable'):records=records[:1]
        value=english_metadata(code,records)
        if value['provenance'].get('referenceCode',{}).get('sourceUrl')!=address:return None
        return value
    except (StopWork,RemoteError):raise
    except Exception:return None
    finally:_metadata_deadline.reset(token)


def _page_fields(provider,page_url,soup):
    name = 'source-' + provider.lower()
    proof = {'provider':name,'referenceCode':'','sourceUrl':page_url,
             'fetchedAt':datetime.now(timezone.utc).isoformat().replace('+00:00','Z')}
    patch, project = {}, {'sourceIdentity':{'provider':name,'sourceUrl':page_url}}
    def text(value, limit):
        return bounded_text(re.sub(r'\s+',' ',str(value or '')).strip(),limit)
    def node_text(node):
        return (node.get('content') or node.get_text(' ',strip=True)) if node else ''
    def values(value):
        items = value if isinstance(value,list) else [value] if value else []
        return [item.get('name','') if isinstance(item,dict) else item for item in items]
    def unique(items,limit=80):
        found = {}
        for item in items:
            if not isinstance(item,str): continue
            item=text(item,limit)
            if item: found.setdefault(unicodedata.normalize('NFKC',item).casefold(),item)
        return list(found.values())
    records=[]
    for node in soup.select('script[type="application/ld+json"]')[:16]:
        try:
            value=json.loads(node.string or node.get_text())
            records.extend(value if isinstance(value,list) else value.get('@graph',[value]) if isinstance(value,dict) else [])
        except (ValueError,TypeError): pass
    record=next((row for row in records if isinstance(row,dict) and
                 any(kind in {'Movie','VideoObject'} for kind in values(row.get('@type'))) and
                 (not row.get('url') or row.get('url')==page_url)),{})
    raw_title=text(record.get('name') or node_text(soup.select_one('h1')) or
               node_text(soup.select_one('meta[property="og:title"]')) or (node_text(soup.title) if provider in _CATALOG else ''),4096)
    title=bounded_text(raw_title,255)
    if title: patch['title']=title
    if raw_title!=title:project['originalTitle']=raw_title
    raw_description=text(record.get('description') or node_text(soup.select_one('[itemprop="description"]')) or
                     node_text(soup.select_one('.story_description')) or node_text(soup.select_one('.block-details .description')) or node_text(soup.select_one('meta[name="description"]')),4096)
    if raw_description and raw_description.casefold()!=raw_title.casefold(): patch['semanticDescription']=bounded_text(raw_description,1000)
    cast=values(record.get('actor'))+values(record.get('actors'))
    tags=values(record.get('genre'))
    if provider=='CzechVideo':
        paragraph=soup.select_one('.news-text p')
        sibling=paragraph.next_sibling if paragraph else None
        if isinstance(sibling,str) and sibling.strip():cast.append(sibling.strip())
    if provider in _CATALOG:
        cast += [a.get_text(' ',strip=True) for a in soup.select('.w1 a[href*="/actress/"],.w1 a[href*="/actor/"],.info a[href*="/star-name/"],.mvic-info a[href*="actor"],.video-info a[href*="/pornstar"],main a[href*="/pornstar"],.single-video-info-content a[href*="/pornstar/"]')]
        tags += [a.get_text(' ',strip=True) for a in soup.select('.w1 a[href*="/tag/"],.box_in2 a[href*="/tags/"],.info a[href*="/category"],.mvic-info a[href*="category"],.popout[href*="/category/"],a[href*="/tags-name/"],.tags a')]
    elif provider=='FullPorn':
        cast += [node.get_text(' ',strip=True) for node in soup.select('.block-details a[href*="/models/"]')]
        tags += [node.get_text(' ',strip=True) for node in soup.select('.block-details a[href*="/categories/"]')]
    elif provider=='HQPorner':
        cast += [node.get_text(' ',strip=True) for node in soup.select('li.fa-star-o a[href*="/actress/"]')]
        tags += [node.get_text(' ',strip=True) for node in soup.select('a.tag-link[href*="/category/"]')]
    elif provider=='JoysPorn':
        cast += [node.get_text(' ',strip=True) for node in soup.select('.vid_info a[href*="/models/"],.vid_info a[href*="/pornstars/"]')]
        tags += [node.get_text(' ',strip=True) for node in soup.select('.vid_info a[href*="/tags/"]')]
    elif provider=='JOSPorn':
        story=soup.select_one('.story_description')
        if story:
            raw=story.get_text(' ',strip=True)
            names=re.match(r'^Pornstars?\s*:\s*(.+?)(?:\s+-\s+|$)',raw,re.I)
            if names:cast += [part.strip() for part in names.group(1).split(',')]
            known={urllib.parse.urljoin(page_url,node.get('href','')) for node in soup.select('#leftcategories a[href]')}
            scope=story.find_parent(id='dle-content') or story.parent
            tag_nodes=scope.select('a[href]') if 'contentlist' in (scope.get('class') or []) else scope.select('.contentlist a[href]')
            tags += [node.get_text(' ',strip=True) for node in tag_nodes if urllib.parse.urljoin(page_url,node.get('href','')) in known]
    elif provider=='RexPorn':
        cast += [node.get_text(' ',strip=True) for node in soup.select('#info_v a[href*="/pornstar/"]')]
        tags += [node.get_text(' ',strip=True).lstrip('#') for node in soup.select('#info_v a[href*="/videos/"]')]
    studio_values=values(record.get('productionCompany'))
    if provider=='FullPorn': studio_values += [node.get_text(' ',strip=True) for node in soup.select('.block-details a[href*="/sites/"]')]
    if provider=='RexPorn': studio_values += [node.get_text(' ',strip=True) for node in soup.select('#info_v a[href*="/channel/"]')]
    if provider in _NATIVE_JAV:
        cast += [node_text(a) for a in soup.select('[itemprop="actor"] [itemprop="name"],meta[property="video:actor"][content]:not([content*="/"]),.video-info a[href*="/actresses/"],.models .model a[title] span')]
        tags += [node_text(a) for a in soup.select('meta[property="video:tag"],.video-info a[href*="/genres/"],.video-tags a,.post-tags a')]
        studio_values += [node_text(a) for a in soup.select('.video-info a[href*="/makers/"],[itemprop="productionCompany"] [itemprop="name"]')]
    cast=unique(cast)
    if cast and len(cast)<=128: patch['performers']=cast
    tags=unique(tags)
    tags=[tag for tag in tags if not non_content_tag_reason(tag)]
    if tags: patch['tags']=tags[:24]
    studios=unique(studio_values,255)
    if len(studios)==1: patch['studio']=studios[0]
    if provider=='FullPorn' and title:
        parts=raw_title.split(' - ');credit_names={value.casefold() for value in cast+studios}
        while len(parts)>1 and parts[0].strip().casefold() in credit_names:parts.pop(0)
        cleaned=' - '.join(parts).strip()
        if cleaned and cleaned!=title:
            project['originalTitle']=raw_title
            project['titleCleanup']={'method':'leading-source-credits','originalTitle':raw_title}
            title=bounded_text(cleaned,255);patch['title']=title
    if not title: raise ValueError('Provider metadata page did not expose a video title')
    duration=text(record.get('duration') or node_text(soup.select_one('[itemprop="duration"]')) or node_text(soup.select_one('li.fa-clock-o')),80)
    if not duration and provider=='JoysPorn':
        match=re.search(r'Duration:\s*((?:[0-9]+:)?[0-9]{1,2}:[0-9]{2})',' '.join(node.get_text(' ',strip=True) for node in soup.select('.vid_info')),re.I)
        if match:duration=match.group(1)
    if provider in _CATALOG and not duration:
        match=re.search(r'(?:\d+:)?\d+:\d\d',' '.join(node_text(n) for n in soup.select('.runtime,.news-text,.video-info,.block-details .info')))
        if match:duration=match[0]
    if duration:
        project['duration']=bounded_text(duration,64)
        clock=re.fullmatch(r'(?:(\d+):)?([0-5]?\d):([0-5]\d)',duration)
        iso=re.fullmatch(r'PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?',duration,re.I)
        if clock or iso:
            units=(clock or iso).groups();seconds=sum(int(value or 0)*factor for value,factor in zip(units,[3600,60,1]))
            if seconds:project['durationMinutes']=round(seconds/60,3)
    date_node=soup.select_one('time,[itemprop="uploadDate"],li.fa-calendar')
    date_label=text(record.get('uploadDate') or (date_node.get('datetime') or node_text(date_node) if date_node else ''),100)
    if not date_label and provider in _CATALOG:
        release=re.search(r'Release Date:\s*([\d-]+)',node_text(soup.select_one('.infometa')))
        date_label=release[1] if release else node_text(soup.select_one('.date,meta[property="article:published_time"]'))
    if date_label:
        project['sourcePublicationLabel']=date_label
        published=parse_date(date_label) or hq_date_label(date_label,time.time())
        if published is not None and 0<=published<=time.time()+86400:
            project['publishedAt']=published
            project['publicationDatePrecision']='day' if date_label.casefold() in {'today','yesterday'} or 'ago' in date_label.casefold() else 'source'
    if provider=='JAVGuru':
        for row in soup.select('.inside-article .infoleft li'):
            label,_,value=row.get_text(' ',strip=True).partition(':')
            key={'director':'director','series':'series','release date':'releaseDate'}.get(label.strip().lower())
            if key and value.strip():project[key]=bounded_text(value.strip(),255)
    project['fieldProvenance']={field:dict(proof) for field in ['duration','durationMinutes','publishedAt','sourcePublicationLabel','director','series','releaseDate','originalTitle'] if field in project}
    project['missingFields']=[key for key in ['semanticDescription','performers','tags','studio'] if key not in patch]
    return {'provider':name,'referenceCode':'','patch':patch,
            'provenance':{field:dict(proof) for field in patch},'projectData':project}


def _jos_quality_sources(soup, page_url):
    sources = {}
    for script in soup.select('script'):
        for match in re.finditer(r'\[(\d{3,4})p\]\s*(https://[^"\'\s,]+?\.mp4(?:\?[^"\',\s]*)?)', script.get_text()):
            try:
                sources[match.group(1)] = custom_source_url('JOSPorn', match.group(2), kind='media')
            except ValueError:
                continue
    return sources


def custom_quality(provider, page_url, *, cancel_check=None, deadline=None, detail_soup=None):
    """Resolve truthful quality options without returning signed media URLs."""
    page_url = custom_source_url(provider, page_url, kind='detail')
    if provider in {'CzechVideo','PornHD8K','JAVGuru'}:return {'status':'unavailable','options':[]}
    if provider in _CATALOG or provider in {'FullPorn','JOSPorn','HQPorner'}:
        soup = detail_soup or _custom_detail(provider, page_url, cancel_check=cancel_check, deadline=deadline)
        sources = _catalog_files(provider,page_url,soup,cancel_check=cancel_check,deadline=deadline) if provider in _CATALOG else _hq_quality_sources(soup,page_url,cancel_check=cancel_check,deadline=deadline) if provider=='HQPorner' else _jos_quality_sources(soup,page_url) if provider == 'JOSPorn' else _full_quality_sources(provider, page_url, soup)
        options = sorted(sources, key=int, reverse=True)
        return {'status': 'available' if options else 'unavailable', 'options': options}
    if provider in {'JoysPorn', 'RexPorn'}:
        if not custom_playwright_available():
            return {'status': 'unavailable', 'options': []}
        result=_playwright_provider_source(provider,page_url,inspect_only=True,cancel_check=cancel_check,deadline=deadline)
        return {'status':'available' if result['options'] else 'unavailable','options':result['options']}
    # JOSPorn is intentionally unsupported when the public endpoint returns a
    # challenge. No browser challenge-solving or hidden-token path is used.
    soup = _custom_detail(provider, page_url, cancel_check=cancel_check, deadline=deadline)
    if soup.select_one('title') and 'just a moment' in soup.select_one('title').get_text(' ', strip=True).casefold():
        raise ValueError('Provider access challenge; automatic browsing is disabled')
    return {'status': 'unavailable', 'options': []}


def resolve_custom_media_source(provider, page_url, quality, *, cancel_check=None, deadline=None):
    """Resolve one source for a transfer; the ephemeral URL must not be persisted."""
    page_url = custom_source_url(provider, page_url, kind='detail')
    if provider in {'JoysPorn', 'RexPorn'}:
        result=_playwright_provider_source(provider,page_url,quality=quality,cancel_check=cancel_check,deadline=deadline)
        source_url=custom_source_url(provider,result['url'],kind='media')
        return {'url':source_url,'quality':result['quality'],'referer':page_url,'provider':provider}
    soup = _custom_detail(provider, page_url, cancel_check=cancel_check, deadline=deadline)
    sources = _catalog_files(provider,page_url,soup,cancel_check=cancel_check,deadline=deadline) if provider in _CATALOG else _hq_quality_sources(soup,page_url,cancel_check=cancel_check,deadline=deadline) if provider=='HQPorner' else _jos_quality_sources(soup,page_url) if provider == 'JOSPorn' else _full_quality_sources(provider, page_url, soup)
    if not sources:
        raise ValueError('Provider detail page did not expose a direct MP4 source')
    available = sorted(sources, key=int)
    if quality == 'highest':
        selected = available[-1]
    elif quality == 'lowest':
        selected = available[0]
    elif isinstance(quality, str) and re.fullmatch(r'\d{3,4}', quality) and quality in sources:
        selected = quality
    else:
        raise ValueError('Requested provider quality is not available on the current detail page')
    source_url = custom_source_url(provider, sources[selected], kind='media')
    return {'url': source_url, 'quality': selected, 'referer': page_url, 'provider': provider}


class _RedirectedMediaDenied(urllib.error.HTTPError):
    pass


def custom_download_failure(error):
    if isinstance(error,_RedirectedMediaDenied):return 'source_redirect_403'
    if re.fullmatch(r'Cloudflare verification failed \(code [1-6][0-9]{5}\)\.',str(error)):return 'source_access_challenge'
    if _browser_navigation_interrupted(error):return 'source_navigation_interrupted'
    if any(cls.__module__.startswith('playwright.') for cls in type(error).__mro__) and 'has been closed' in str(error):return 'source_browser_closed'
    curl_code=_curl_request_code(error)
    if curl_code==28:return 'source_timeout'
    if _curl_transient_failure(error):return 'source_connection_failed'
    known = {
        'Provider default download is not enabled on this runner': 'source_browser_missing',
        'The standard Playwright browser runtime is not installed': 'source_browser_missing',
        'Private source browser display is unavailable': 'source_browser_missing',
        'The standard curl media runtime is not installed': 'source_browser_missing',
        'Provider detail page was not available': 'source_page_unavailable',
        'Provider access challenge; automatic download is disabled': 'source_access_challenge',
        'Provider default download control is unavailable': 'source_control_missing',
        'Provider exposed ambiguous media requests': 'source_ambiguous_media',
        'Provider default download did not expose a direct media request': 'source_link_missing',
        'Provider detail page did not expose a direct MP4 source': 'source_link_missing',
        'Requested provider quality is not available on the current detail page': 'source_quality_unavailable',
        'Provider access challenge; automatic browsing is disabled': 'source_access_challenge',
        'Provider blocked this worker; no interactive verification is available': 'source_access_blocked',
        'Provider video exceeds available runner storage': 'source_storage_insufficient',
        'Provider response was not a video stream': 'source_not_video',
        'Provider video transfer ended before completion': 'download_incomplete',
        'Provider returned an incomplete byte range': 'download_incomplete',
        'Provider video has inconsistent size headers': 'download_incomplete',
    }
    if isinstance(error,http.client.IncompleteRead): return 'download_incomplete'
    if isinstance(error,ConnectionError): return 'source_connection_failed'
    if isinstance(error,OSError) and error.errno==28: return 'source_storage_insufficient'
    if isinstance(error, urllib.error.HTTPError):
        return 'source_http_' + str(error.code) if error.code in {403,404,410,429,500,502,503,504} else 'source_http_failed'
    if type(error).__name__ in {'TimeoutError','TimeoutExpired'}:
        return 'source_timeout'
    if isinstance(error,urllib.error.URLError):
        return 'source_connection_failed'
    wrapped = re.fullmatch(r'Provider request failed \(HTTP (403|404|410|429|500|502|503|504)\)\.',str(error))
    if wrapped: return 'source_http_'+wrapped.group(1)
    return known.get(str(error),'source_download_failed')


def source_browse_failure(error):
    """Public diagnostic without exception messages, response bodies or signed URLs."""
    code=re.fullmatch(r'Cloudflare verification failed \(code ([1-6][0-9]{5})\)\.',str(error))
    if code:return 'The source rejected this browser verification (Cloudflare code '+code.group(1)+').'
    if isinstance(error,urllib.error.HTTPError):
        status=error.code if isinstance(error.code,int) and 100<=error.code<=599 else 'unknown'
        return 'The source website returned HTTP '+str(status)+'.'
    code=custom_download_failure(error)
    messages={
        'source_access_challenge':'The source returned an access challenge instead of its video catalog.',
        'source_access_blocked':'The source blocked this worker and did not offer a verification control. This is not a checkbox challenge.',
        'source_browser_missing':'The source browser runtime is unavailable on this runner.',
        'source_timeout':'The source website did not respond before the request deadline.',
        'source_connection_failed':'The source connection was interrupted.',
        'source_navigation_interrupted':'The source browser changed pages before its catalog was ready. Retry the page.',
        'source_browser_closed':'The source browser closed before this request completed. Retry the page.',
    }
    known={
        'The standard browser runtime is required for JOSPorn':'The source browser runtime is unavailable on this runner.',
        'Provider browser kept navigating before its page was ready':'The source kept changing pages before its catalog became ready.',
        'Provider page did not render its category navigation':'The source page did not render its catalog navigation before the deadline.',
        'Provider returned a different catalog page':'The site returned the wrong page. Duplicate results were discarded.',
        'Provider returned no usable categories':'The source page did not contain recognized categories.',
    }
    return messages.get(code,known.get(str(error),'The source catalog could not be read ('+type(error).__name__+').'))


def _source_media_type(headers):
    values=[part.split(';',1)[0].strip().lower() for part in (headers.get('Content-Type') or '').split(',')]
    if not values or any(value not in {'video/mp4','application/octet-stream'} for value in values):
        raise ValueError('Provider response was not a video stream')
    return 'video/mp4' if 'video/mp4' in values else 'application/octet-stream'


def _source_media_length(headers):
    raw=headers.get('Content-Length')
    values=[part.strip() for part in raw.split(',')] if raw is not None else []
    if values and (any(not re.fullmatch(r'[0-9]+',part) for part in values) or len({int(part) for part in values})!=1):
        raise ValueError('Provider video has inconsistent size headers')
    total=int(values[0]) if values else 0
    if values and not total:raise ValueError('Provider video transfer ended before completion')
    byte_range=headers.get('Content-Range')
    if byte_range:
        match=re.fullmatch(r'bytes ([0-9]+)-([0-9]+)/([0-9]+)',byte_range.strip())
        if not match:raise ValueError('Provider returned an incomplete byte range')
        start,end,size=map(int,match.groups())
        if start!=0 or end+1!=size or size<=0 or total and total!=size:
            raise ValueError('Provider returned an incomplete byte range')
        total=size
    return total


def download_custom_media_source(provider, page_url, quality, folder, cancel, progress, *, deadline=None, on_resolved=None):
    """Stream one validated public source to a private temporary file with cancellation."""
    resolved = resolve_custom_media_source(provider, page_url, quality, cancel_check=cancel.is_set, deadline=deadline)
    source_url = resolved['url']
    if on_resolved is not None: on_resolved()
    custom_source_url(provider,source_url,kind='media')
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    destination = folder / ('source-' + (resolved['quality'] if resolved['quality'] else 'default') + '.mp4')
    temporary = destination.with_suffix(destination.suffix + '.partial')
    timeout = 30 if deadline is None else min(30, deadline - time.monotonic())
    if timeout <= 0 or cancel.is_set():
        raise StopWork()
    try:
        opened=_curl_media_open(provider,source_url,referer=resolved['referer'],timeout=timeout,
                                deadline=deadline,cancel_check=cancel.is_set)
        with opened as response:
            final_url = response.geturl()
            custom_source_url(provider,final_url,kind='media')
            _source_media_type(response.headers)
            total = _source_media_length(response.headers)
            free_bytes = shutil.disk_usage(folder).free
            if total < 0 or total > free_bytes:
                raise ValueError('Provider video exceeds available runner storage')
            with temporary.open('wb', buffering=1024*1024) as output:
                done = 0
                next_report = 0
                prefix = bytearray()
                while True:
                    if _custom_cancelled(cancel.is_set, deadline):
                        raise StopWork()
                    sock = getattr(getattr(getattr(response, 'fp', None), 'raw', None), '_sock', None)
                    if sock is not None:
                        remaining = 30 if deadline is None else max(.1, min(30, deadline - time.monotonic()))
                        sock.settimeout(remaining)
                    piece = getattr(response, 'read1', response.read)(64 * 1024)
                    if not piece:
                        break
                    # Some servers label an HTML error page as a binary download.
                    # Retain only a short prefix even when reads are fragmented.
                    if len(prefix)<512:
                        prefix.extend(piece[:512-len(prefix)])
                        if bytes(prefix).removeprefix(b'\xef\xbb\xbf').lstrip().lower().startswith((b'<!doctype html',b'<html',b'<head>',b'<body>',b'#extm3u')):
                            raise ValueError('Provider response was not a video stream')
                    if total and done + len(piece) > total:
                        raise ValueError('Provider video has inconsistent size headers')
                    if done + len(piece) > free_bytes:
                        raise ValueError('Provider video exceeds available runner storage')
                    output.write(piece)
                    done += len(piece)
                    if done >= next_report and done != total:
                        progress(done, total, 0, 'bytes')
                        next_report = done + 256*1024
                output.flush()
                os.fsync(output.fileno())
            if done <= 0 or total and done != total:
                raise ValueError('Provider video transfer ended before completion')
        # EOF, curl exit and disk flush must all succeed before reporting completion.
        if _custom_cancelled(cancel.is_set,deadline):raise StopWork()
        progress(done,total or done,0,'bytes')
        if _custom_cancelled(cancel.is_set,deadline):raise StopWork()
        os.replace(temporary, destination)
        return destination
    except Exception:
        temporary.unlink(missing_ok=True)
        raise


_SOURCE_PAGES = threading.local()


def _render_listing_page(provider,base,form,page,*,cancel_check=None,deadline=None):
    def fetch(url,values=None):
        return _custom_fetch_html(provider,url,kind='listing',form=values,cancel_check=cancel_check,deadline=deadline)
    if form:
        if page>1:
            if not custom_playwright_available():
                raise ValueError('Provider search pagination requires the browser runtime')
            form={**form,'_flowPage':page}
        return base,fetch(base,form)
    if provider=='HQPorner':
        url=_custom_page_url(provider,base,page)
        return url,fetch(url)
    # Retain public links only. If the runner changes, recover continuation
    # links from the source's first page, under the same cancellation budget.
    if not hasattr(_SOURCE_PAGES,'links'):_SOURCE_PAGES.links={}
    cache=_SOURCE_PAGES.links
    key=(provider,base)
    if page==1:cache.pop(key,None)
    if len(cache)>=64 and key not in cache:cache.pop(next(iter(cache)))
    stamp,links=cache.get(key,(0,{}))
    if time.monotonic()-stamp>300:links={}
    links[1]=base
    index=max(n for n in links if n<=page)
    while True:
        url=links[index]
        soup=fetch(url)
        current=getattr(soup,'_flow_source_url',None) or url
        if provider=='FullPorn':
            page_marker=soup.select_one('.pagination .page-current')
            returned=page_marker.get_text(strip=True) if page_marker else ''
            if returned.isascii() and returned.isdigit() and returned!=str(index):
                raise ValueError('Provider returned a different catalog page')
        following=_source_page_link(provider,soup,current,index+1)
        if following:links[index+1]=following
        if index==page:
            if len(links)>128:links={n:u for n,u in links.items() if n>=index-64}
            cache[key]=(time.monotonic(),links)
            return current,soup
        target=_source_page_link(provider,soup,current,page)
        if target:links[page]=target;index=page
        elif following:index+=1
        else:raise ValueError('Provider search pagination continuation is unavailable')


def custom_browse_listing(task, *, cancel_check=None, deadline=None):
    provider = task['provider']
    category = task.get('category', 'feed:latest')
    if category == 'latest':
        category = 'feed:latest'
    page, offset = task.get('page', 1), task.get('offset', 0)
    query = str(task.get('query') or '').strip()
    if type(page) is not int or not 1 <= page <= 10000 or type(offset) is not int or not 0 <= offset <= 100000 or len(query) > (2048 if category in {'__quality__','__details__'} or provider=='HQPorner' and category=='feed:performer' else 120):
        raise ValueError('Invalid browse request')
    if category == '__categories__':
        if query or page != 1 or offset:
            raise ValueError('Invalid category discovery request')
        return {'categories': _custom_categories(provider, cancel_check=cancel_check, deadline=deadline),
                'items': [], 'hasNext': False, 'nextOffset': None}
    if category in {'__quality__','__details__'}:
        page_url = custom_source_url(provider, query, kind='detail')
        detail = _custom_detail(provider, page_url, cancel_check=cancel_check, deadline=deadline)
        title_node = detail.select_one('h1') or detail.select_one('meta[property="og:title"]') or detail.select_one('title')
        title = (title_node.get('content') if title_node and title_node.name == 'meta' else title_node.get_text(' ', strip=True) if title_node else '')
        title = bounded_text(title, 200).strip()
        try:
            qualities=custom_quality(provider,page_url,cancel_check=cancel_check,deadline=deadline,detail_soup=detail)
        except (StopWork,RemoteError):raise
        except Exception:
            if category!='__details__':raise
            qualities={'status':'unavailable','options':[]}
        item = {'url': page_url, 'title': title or 'Video detail', 'thumbnail': '', 'duration': '', 'referenceCode': '',
            'quality': qualities}
        if category=='__details__':
            metadata=custom_source_metadata(provider,page_url,detail_soup=detail,deadline=deadline)
            if provider in _CATALOG:
                item['streams']=list(dict.fromkeys(bounded_text(a.get_text(' ',strip=True),80) for a in detail.select('.le-server:not([style*="display:none"]) a.btn-eps, .infometa a[href*="rapidgator.net/"], .infometa a[href*="k2s.cc/"]')))[:32]
            if provider=='JAVGuru':
                supplement=guru_preview(page_url,detail,deadline)
                if supplement:
                    item['referenceCode']=supplement['referenceCode']
                    item['javMetadata']=supplement
            item['metadata']=metadata
            item['title']=bounded_text(metadata['patch'].get('title') or title,200)
            item['duration']=metadata['projectData'].get('duration','')
            item['publishedAt']=metadata['projectData'].get('publishedAt')
        return {'items': [item], 'hasNext': False, 'nextOffset': None}
    if provider in _CATALOG:
        rows,has_source_next=_catalog_listing(provider,category,query,page,cancel_check=cancel_check,deadline=deadline)
    else:
        category_url = query if category.startswith('category:') else None
        search_query = '' if category_url else query
        base, form = _custom_base(provider, category, search_query, category_url)
        url,soup=_render_listing_page(provider,base,form,page,cancel_check=cancel_check,deadline=deadline)
        rows = (_hq_random_rows(soup,url,cancel_check=cancel_check,deadline=deadline) if provider=='HQPorner' and category=='feed:random' else _custom_video_rows(provider, soup, url))
        has_source_next = _custom_has_next(provider, soup, url, page)
    items, next_offset = [], None
    for index in range(offset, len(rows)):
        if _custom_cancelled(cancel_check, deadline):
            raise StopWork()
        row = rows[index]
        item = {key: row[key] for key in ('url', 'title', 'thumbnail', 'duration', 'referenceCode')}
        item['quality'] = {'status': 'not_checked', 'options': []}
        if row.get('publishedAt') is not None:
            item['publishedAt'] = row['publishedAt']
        candidate = {'claimToken': task.get('claimToken', ''), 'items': [*items, item],
                     'hasNext': True, 'nextOffset': index + 1}
        if len(items) >= 100 or len(json.dumps(candidate).encode('utf-8')) > 250000:
            next_offset = index
            break
        items.append(item)
    return {'items': items, 'hasNext': bool(has_source_next or next_offset is not None), 'nextOffset': next_offset}


def _native_verified_response(provider,address,*,cancel_check=None,deadline=None):
    """Browser HTML for a blocked native adapter; no cookies leave the browser."""
    from uav_downloader.core import config
    import requests
    keys={'JableTV':'jable','MissAV':'missav','SupJav':'supjav'}
    hosts=set(config.MIRRORS.get(keys.get(provider,''),set()))
    def validate(url):
        parts=checked_url(url)
        if parts.scheme!='https' or parts.port not in (None,443) or parts.hostname not in hosts:
            raise ValueError('Source URL is outside the provider allowlist')
        return url
    address=validate(address)
    def budget():
        if _custom_cancelled(cancel_check,deadline):raise StopWork()
        return max(1,min(25000,int((deadline-time.monotonic())*1000))) if deadline else 25000
    with _source_browser(provider,budget()) as state:
        page,context=state['page'],state['context']
        def route_request(route):
            parts=urllib.parse.urlsplit(route.request.url)
            allowed=parts.hostname in hosts|{'challenges.cloudflare.com','static.cloudflareinsights.com'}
            if (parts.scheme=='https' and parts.port in (None,443) and allowed and route.request.resource_type!='media'
                    and (parts.hostname=='challenges.cloudflare.com' or route.request.resource_type not in {'image','font'})):route.continue_()
            else:route.abort()
        context.route('**/*',route_request)
        response=_source_goto(page,address,timeout=budget())
        if response is None:raise ConnectionError('Provider navigation returned no response')
        _hq_wait_for_document(page,response,address,'h1,main,.container,.grid,div.post,a[href]',provider=provider,cancel_check=cancel_check,deadline=deadline)
        html=_browser_page_read(page,'content',cancel_check=cancel_check,deadline=deadline)
        if len(html.encode('utf-8'))>4000000:raise ValueError('Provider response too large')
        result=requests.Response();result.status_code=200;result.url=validate(page.url)
        result._content=html.encode('utf-8');result.encoding='utf-8';result.headers['Content-Type']='text/html; charset=utf-8'
        return result


def _native_listing(provider,browser,url,*,cancel_check=None,deadline=None):
    """Preserve the native fetch; add a browser only for explicit challenge errors."""
    from uav_downloader.sites.base import MirrorsBlockedError
    try:
        return browser.fetch_page(url)
    except MirrorsBlockedError:
        if getattr(_VERIFICATION,'worker',None) is None or not custom_playwright_available():raise
    class BrowserFetchFailed(BaseException):
        # Native mirror loops catch Exception and retry. An interactive browser
        # result/cancellation belongs to this one session and must not be replayed.
        def __init__(self,error):self.error=error
    def rendered(address):
        try:return _native_verified_response(provider,address,cancel_check=cancel_check,deadline=deadline)
        except Exception as error:raise BrowserFetchFailed(error) from None
    class VerifiedSession:
        # The native session constructor can itself be the challenged request.
        # Rendered reads need no second HTTP session or copied credentials.
        headers={}
        def get(self,address,**_kwargs):
            return rendered(address)
    session=VerifiedSession()
    adapted=type('Verified'+browser.__name__,(browser,),{'_get_scraper':classmethod(lambda _cls:session)})
    try:return adapted.fetch_page(url)
    except BrowserFetchFailed as failure:raise failure.error from None


def browse_listing(task, *, cancel_check=None, deadline=None):
    """Read one source page without creating a download or contacting a destination."""
    if task.get('provider') in CUSTOM_SOURCE_SITES:
        return custom_browse_listing(task, cancel_check=cancel_check, deadline=deadline)
    from uav_downloader.apps.watch_categories import SITES, find_target, iter_targets
    provider = task['provider']
    if provider not in {'JableTV','MissAV','SupJav'} or provider not in SITES:
        raise ValueError('Unknown source provider')
    browser = SITES[provider]['browser']
    category = task.get('category', 'latest')
    if category == 'latest':
        preferred = 'feed:latest' if provider in {'JableTV', 'MissAV', 'SupJav'} else None
        target = find_target(provider, preferred) if preferred else None
        target = target or next(iter(iter_targets(provider)))
    else:
        target = find_target(provider, category)
    if not target:
        raise ValueError('Unknown source category')
    page, offset, query = task.get('page', 1), task.get('offset', 0), str(task.get('query') or '').strip()
    if type(page) is not int or not 1 <= page <= 10000 or type(offset) is not int or not 0 <= offset <= 100000 or len(query) > 120:
        raise ValueError('Invalid browse request')

    def cancelled():
        return bool(cancel_check and cancel_check()) or deadline is not None and time.monotonic() >= deadline

    if cancelled():
        raise StopWork()
    if query:
        if provider == 'JableTV':
            base = 'https://jable.tv/search/?q=' + urllib.parse.quote(query, safe='')
        elif provider == 'MissAV':
            base = 'https://missav.ai/search/' + urllib.parse.quote(query, safe='')
        else:
            base = browser.search_url(query)
    else:
        base = target['url']
    if provider == 'JableTV':
        parts = urllib.parse.urlsplit(base)
        pairs = [(key, value) for key, value in urllib.parse.parse_qsl(parts.query, keep_blank_values=True) if key != 'from']
        pairs.append(('from', str(page)))
        url = urllib.parse.urlunsplit((parts.scheme, parts.netloc, parts.path, urllib.parse.urlencode(pairs), ''))
    else:
        url = browser.page_url(base, page)
    checked_url(url)
    rows = _native_listing(provider,browser,url,cancel_check=cancelled,deadline=deadline)
    if not isinstance(rows, (list, tuple)):
        raise ValueError('Unexpected source listing')
    has_source_next = getattr(rows, 'has_next', None)
    if has_source_next is None:
        has_source_next = len(rows) >= 12
    items, next_offset = [], None
    for index in range(offset, len(rows)):
        if cancelled():
            raise StopWork()
        row = rows[index]
        if not isinstance(row, dict) or not row.get('url'):
            continue
        address = urllib.parse.urljoin(url, str(row['url']))
        checked_url(address)
        if len(address) > 2048:
            raise ValueError('Source URL exceeds supported length')
        title = bounded_text(row.get('title') or address, 200)
        thumbnail = str(row.get('thumbnail') or '')
        if thumbnail:
            thumbnail = urllib.parse.urljoin(url, thumbnail)
            parsed = urllib.parse.urlsplit(thumbnail)
            if parsed.scheme != 'https' or parsed.username or parsed.password or len(thumbnail) > 2048:
                thumbnail = ''
        item = {'url': address, 'title': title, 'thumbnail': thumbnail,
                'duration': bounded_text(row.get('duration') or '', 64), 'referenceCode': infer_reference_code(address, row.get('title') or '')}
        candidate = {'claimToken': task.get('claimToken', ''), 'items': [*items, item],
                     'hasNext': True, 'nextOffset': index + 1}
        # json_request uses this serialization. Do not advance past an unreturned row.
        if len(items) >= 100 or len(json.dumps(candidate).encode('utf-8')) > 250000:
            next_offset = index
            break
        items.append(item)
    return {'items': items, 'hasNext': bool(has_source_next or next_offset is not None), 'nextOffset': next_offset}


def valid_epoch(value):
    return type(value) in (int, float) and 0 <= value < 253402300800


def epoch_deadline(value, maximum):
    return time.monotonic() + max(0, min(maximum, value - time.time()))


class Worker:
    def __init__(self, origin, token, root, *, allow_loopback=False, max_seconds=2700):
        checked_url(origin, allow_loopback)
        self.origin, self.token = origin.rstrip('/'), token
        self.root = Path(root).resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.allow_loopback = allow_loopback
        self.deadline = time.monotonic() + min(max_seconds, 21000)
        self.stop = threading.Event()
        self.worker_id = os.environ.get('GITHUB_RUN_ID', str(uuid.uuid4()))
        self.shared_worker = False
        self.purpose = 'browse' if os.environ.get('FLOW_WORKER_PURPOSE') == 'browse' else 'transfer'
        self.browse_idle_seconds = max(0, min(3600, int(os.environ.get('FLOW_BROWSE_IDLE_SECONDS', '3600'))))
        self.browse_idle_until = None
        self.claim_retry_deadline = None

    def api(self, path, data=None):
        operation='control_api'
        if path == '/work-state':
            _phase.set('checking queued work in Flow')
        elif path == '/browse/claim':
            _phase.set('claiming a source page in Flow')
        elif path.startswith('/browse/'):
            _phase.set('returning a source page to Flow')
        elif path == '/metadata/claim':
            _phase.set('claiming metadata work in Flow')
        elif path.startswith('/metadata/'):
            _phase.set('returning metadata to Flow')
        elif path == '/scans/claim':
            _phase.set('claiming a watcher scan in Flow')
        elif path == '/claim':
            _phase.set('claiming a transfer in Flow')
            operation='claim_transfer'
        else:
            _phase.set('updating work in Flow')
            operation=next((label for suffix,label in [('/sync-metadata','sync_metadata'),('/checkpoint','checkpoint'),('/destination','destination'),('/heartbeat','heartbeat'),('/release','release')] if path.endswith(suffix)),operation)
        timeout = None
        if self.claim_retry_deadline is not None:
            timeout = min(20, self.claim_retry_deadline - time.monotonic())
            if timeout <= 0:
                raise TimeoutError('Control API recovery deadline expired')
        try:
            return json_request(self.origin + '/api/worker' + path, self.token, data, headers={'X-Flow-Metadata-Scopes':'jav321,saved-text,avdanyu,release-cohort,source-page','X-Flow-Source-Protocol':'3',**({'X-Flow-Console':'1'} if path=='/browse/claim' else {})},expected_origin=self.origin, timeout=timeout)
        except RemoteError as error:
            error.operation=error.operation or operation
            raise

    def initial_state(self):
        # Only this read-only startup check is replayed. Never blindly retry a
        # claim or transfer mutation after an ambiguous response.
        previous = self.claim_retry_deadline
        self.claim_retry_deadline = min(self.deadline - 45, time.monotonic() + 120)
        try:
            for attempt in range(5):
                try:
                    return self.api('/work-state')
                except Exception as error:
                    retryable = isinstance(error, (OSError, urllib.error.URLError)) or isinstance(error, RemoteError) and (error.status == 429 or error.status >= 500)
                    remaining = self.claim_retry_deadline - time.monotonic()
                    if not retryable or attempt == 4 or remaining <= 0:
                        raise
                    print('Flow startup check temporarily unavailable; retrying.', file=sys.stderr, flush=True)
                    if self.stop.wait(min(2 ** (attempt + 1), remaining)):
                        raise InterruptedError('Worker stopped during startup recovery') from None
        finally:
            self.claim_retry_deadline = previous

    def binding(self, job):
        return {'claimToken': job['claimToken'], 'generation': job['generation']}

    def checkpoint(self, job, stage, *, cancel=None, **values):
        if STAGES.index(stage) < STAGES.index(job['stage']):
            return
        payload = {**self.binding(job), 'eventId': str(uuid.uuid4()), 'stage': stage, **values}
        # Same-stage byte reports use GREATEST under a live generation and
        # claim. Replay only the counter, never a storage PUT or stage change.
        telemetry = cancel is not None and stage == job['stage'] and (
            stage == 'uploading' and set(values) == {'uploadedBytes'} or
            stage == 'downloading' and 'bytes' in values and set(values) <= {'bytes','totalBytes'} or
            stage == 'downloading' and set(values) == {'segmentsDone','segmentsTotal'})
        for attempt in range(3):
            if cancel is not None:self.check_stop(cancel)
            try:
                self.api('/jobs/' + job['id'] + '/checkpoint', payload)
                break
            except (RemoteError, OSError, http.client.IncompleteRead) as error:
                if not telemetry or attempt == 2:raise
                if isinstance(error,RemoteError) and error.status not in (408,429,500,502,503,504):raise
                if cancel.wait(1 << attempt):raise StopWork() from None
        job['stage'] = stage

    def destination(self, job):
        return self.api('/jobs/' + job['id'] + '/destination', self.binding(job))

    def panel(self, job, path='', data=None, method=None):
        operation='panel_upload_status'
        if path=='uploads':operation='panel_create_upload'
        elif path.endswith('/parts'):operation='panel_upload_part_grant'
        elif path.endswith('/completion'):operation='panel_complete_upload'
        elif path.endswith('/registration'):operation='panel_registration'
        for attempt in range(2):
            target = self.destination(job)
            checked_url(target['url'], self.allow_loopback)
            try:
                return json_request(target['url'] + '/api/v1/integrations/' + path, target['token'], data, method,
                                    {'X-Nileframe-Installation': target['installationId'], 'X-Nileframe-Generation': str(job['generation'])})
            except RemoteError as error:
                error.operation=error.operation or operation
                if error.status != 401 or attempt:
                    raise

    def heartbeat(self, job, cancel, finished):
        while not finished.wait(15):
            try:
                reply = self.api('/jobs/' + job['id'] + '/heartbeat', self.binding(job))
                if reply['status'] != 'running' or self.stop.is_set() or time.monotonic() > self.deadline - 45:
                    cancel.set()
                    return
            except Exception:
                # Never keep writing after the server can no longer prove ownership.
                cancel.set()
                return

    def check_stop(self, cancel):
        if cancel.is_set() or self.stop.is_set() or time.monotonic() > self.deadline - 30:
            raise StopWork()

    def download(self, job, folder, cancel):
        existing = list(folder.rglob('*.mp4')) + list(folder.rglob('*.mkv')) + list(folder.rglob('*.webm'))
        if len(existing) == 1 and (folder / 'download-complete.json').is_file():
            return existing[0]
        self.checkpoint(job, 'downloading')
        # UAV calls progress under a shared segment lock. Drain telemetry
        # before advancing the stage, but never wait on HTTP under that lock.
        reports = []
        with ThreadPoolExecutor(max_workers=1, thread_name_prefix='flow-progress') as sender:
            try:
                path = self._download_file(job, folder, cancel, sender, reports)
            finally:
                for report in reports:
                    report.result()
        self.check_stop(cancel)
        (folder / 'download-complete.json').write_text('{}', encoding='utf-8')
        return path

    def _download_file(self, job, folder, cancel, sender, reports):
        parsed = checked_url(job['source_url'], self.allow_loopback)
        custom_provider = custom_provider_for_url(job['source_url'])
        last_report = [float('-inf')]
        report_lock = threading.Lock()
        def send(counters):
            try:
                self.checkpoint(job, 'downloading', cancel=cancel, **counters)
            except Exception:
                cancel.set()
                raise

        def progress(done, total, _speed, unit):
            self.check_stop(cancel)
            if unit == 'segments' and total and 0 <= done <= total <= 2147483647:
                counters = {'segmentsDone': int(done), 'segmentsTotal': int(total)}
            elif unit == 'bytes':
                counters = {'bytes': int(done), **({'totalBytes': int(total)} if total else {})}
            else:
                return
            with report_lock:
                final = bool(total) and done == total
                if not final and time.monotonic() - last_report[0] < 5:
                    return
                while reports and reports[0].done():
                    reports.pop(0).result()
                if len(reports) >= (2 if final else 1):
                    return
                last_report[0] = time.monotonic()
                reports.append(sender.submit(send, counters))

        if self.allow_loopback and parsed.hostname in {'localhost', '127.0.0.1', '::1'}:
            # Isolated sample mode uses a generated local video; production
            # downloads always invoke the installed UAV adapter below.
            path = folder / 'sample.mp4'
            with urllib.request.urlopen(job['source_url'], timeout=20) as source, path.open('wb') as output:
                while chunk := source.read(1024 * 1024):
                    self.check_stop(cancel)
                    output.write(chunk)
        elif custom_provider:
            provider = custom_provider
            operation = ['resolve_source']
            try:
                path = download_custom_media_source(provider, job['source_url'], job['quality'], folder, cancel,
                                                    progress, deadline=self.deadline - 30,
                                                    on_resolved=lambda: operation.__setitem__(0,'download_source'))
            except StopWork:
                raise
            except Exception as error:
                if isinstance(error, RemoteError):
                    raise
                reason = custom_download_failure(error)
                if reason=='source_http_403' and operation[0]=='resolve_source':
                    reason='source_resolve_403'
                exception_type=type(error).__name__
                if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]{0,63}',exception_type): exception_type='Exception'
                print('Flow source failure provider='+provider+' operation='+operation[0]+' code='+reason+' exception='+exception_type,file=sys.stderr,flush=True)
                status=403 if reason in {'source_http_403','source_redirect_403','source_resolve_403','source_access_challenge','source_access_blocked'} else 404 if reason=='source_http_404' else 410 if reason=='source_http_410' else 409 if reason in {'source_quality_unavailable','source_browser_missing','source_ambiguous_media','source_storage_insufficient','source_not_video'} else 502
                raise RemoteError(status, reason, 'The selected source could not be resolved or downloaded.',
                                  operation=operation[0]) from None
        else:
            from uav_downloader.web.queue import run_download, validate_job
            from uav_downloader.core.config import DEFAULT_MAX_WORKERS_PER_VIDEO
            try:
                settings = validate_job({'url': job['source_url'], 'resolution': job['quality'], 'max_workers': min(16, max(4, DEFAULT_MAX_WORKERS_PER_VIDEO))})
            except ValueError:
                raise RemoteError(400, 'source_settings_invalid', 'The source URL or download settings were rejected by the maintained adapter.', operation='validate_source') from None
            try:
                downloaded = run_download(settings, folder, cancel, progress)
            except ValueError as error:
                # Only exact upstream constants are safe to classify. Never
                # expose arbitrary exception text (it may contain signed URLs).
                if str(error) == 'Video resolution failed':
                    raise RemoteError(502, 'source_resolution_failed', 'The source adapter could not resolve a playable video.', operation='resolve_source') from None
                if str(error) == 'Adapter destination escaped configured download root':
                    raise RemoteError(409, 'unsafe_download_destination', 'The source adapter rejected its local output path.', operation='resolve_source') from None
                raise
            if not downloaded:
                raise RemoteError(502, 'download_incomplete', 'The source download did not finish.')
            candidates = [p for p in folder.rglob('*') if p.is_file() and p.suffix.lower() in {'.mp4', '.mkv', '.webm', '.mov', '.m4v', '.avi'} and 'temp' not in p.relative_to(folder).parts]
            if len(candidates) != 1:
                raise RemoteError(409, 'ambiguous_output', 'The adapter did not produce exactly one final video.')
            path = candidates[0]
        return path

    def put_part(self, grant, path, offset, length, cancel):
        parsed = checked_url(grant['url'], self.allow_loopback)
        connection_type = http.client.HTTPSConnection if parsed.scheme == 'https' else http.client.HTTPConnection
        connection = connection_type(parsed.hostname, parsed.port, timeout=60)
        try:
            target = urllib.parse.urlunsplit(('', '', parsed.path, parsed.query, ''))
            connection.putrequest('PUT', target)
            for key, value in grant['headers'].items():
                if key.lower() not in {'host', 'content-length', 'authorization'}:
                    connection.putheader(key, value)
            connection.putheader('Content-Length', str(length))
            connection.endheaders()
            with path.open('rb') as source:
                source.seek(offset)
                remaining = length
                while remaining:
                    self.check_stop(cancel)
                    chunk = source.read(min(1024 * 1024, remaining))
                    if not chunk:
                        raise OSError('The local file changed during upload')
                    connection.send(chunk)
                    remaining -= len(chunk)
            response = connection.getresponse()
            response.read(65536)
            if not 200 <= response.status < 300:
                raise RemoteError(response.status, 'storage_upload_failed')
            return response.getheader('ETag', '').strip('"')
        finally:
            connection.close()

    def process(self, job):
        cancel, finished = threading.Event(), threading.Event()
        monitor = threading.Thread(target=self.heartbeat, args=(job, cancel, finished), daemon=True)
        monitor.start()
        folder = self.root / job['asset_id']
        folder.mkdir(exist_ok=True)
        upload_id = job['upload_id']
        try:
            self.check_stop(cancel)
            try:
                receipt = self.panel(job, 'uploads/' + upload_id)
                if receipt['assetId'] != job['asset_id'] or receipt['workId'] != job['id']:
                    raise RemoteError(409, 'receipt_mismatch')
            except RemoteError as error:
                if error.status != 404:
                    raise
                receipt = None
            spec = json.loads(job['upload_input']) if job.get('upload_input') else None
            if not receipt or receipt['status'] == 'pending':
                if shutil.disk_usage(folder).free < 1024**3:
                    raise OSError('Less than 1 GB of free runner storage remains')
                started_download = time.monotonic()
                path = self.download(job, folder, cancel)
                file_size = path.stat().st_size
                print(f"Flow download asset={job['asset_id']} bytes={file_size} seconds={time.monotonic()-started_download:.2f}", file=sys.stderr, flush=True)
                with path.open('rb') as source:
                    checksum = hashlib.file_digest(source, 'sha256').hexdigest()
                if job.get('sha256') and job['sha256'] != checksum:
                    raise RemoteError(409, 'source_changed', 'The source content changed. Review it as a new asset.')
                mime = mimetypes.guess_type(path.name)[0] or 'video/mp4'
                if mime == 'video/x-matroska':
                    mime = 'video/x-matroska'
                spec = spec or {'id': upload_id, 'title': job['title'], 'originalName': job['asset_id'] + path.suffix.lower(), 'type': 'video', 'hidden': False, 'tags': [], 'albums': [], 'source': {'mime': mime, 'size': file_size}}
                self.checkpoint(job, 'downloaded', bytes=file_size, totalBytes=file_size, sha256=checksum, uploadInput=spec)
                receipt = self.panel(job, 'uploads', {'assetId': job['asset_id'], 'workId': job['id'], 'generation': job['generation'], 'sha256': checksum, 'upload': spec})
                self.checkpoint(job, 'uploading',uploadedBytes=0)
                parts = []
                last_upload_report=None
                started_upload=time.monotonic()
                asset = receipt['assets'][0]
                for number in range(1, asset['parts'] + 1):
                    self.check_stop(cancel)
                    offset = (number - 1) * asset['partSize']
                    length = min(asset['partSize'], file_size - offset)
                    checksum_input = {}
                    if receipt.get('partChecksum') == 'md5':
                        with path.open('rb') as source:
                            source.seek(offset)
                            checksum_input['checksum'] = base64.b64encode(hashlib.md5(source.read(length)).digest()).decode()
                    grant = self.panel(job, 'uploads/' + upload_id + '/parts', {'asset': 'source', 'number': number, **checksum_input})
                    if grant['size'] != length:
                        raise RemoteError(409, 'part_size_mismatch')
                    etag = self.put_part(grant, path, offset, length, cancel)
                    if asset['parts'] > 1:
                        if not etag:
                            raise RemoteError(502, 'missing_part_receipt')
                        parts.append({'partNumber': number, 'etag': etag})
                    confirmed_at=time.monotonic()
                    if last_upload_report is None or confirmed_at-last_upload_report>=2 or number==asset['parts']:
                        self.checkpoint(job,'uploading',cancel=cancel,uploadedBytes=offset+length)
                        last_upload_report=confirmed_at
                self.check_stop(cancel)
                receipt = self.panel(job, 'uploads/' + upload_id + '/completion', {'source': parts})
                print(f"Flow upload asset={job['asset_id']} bytes={file_size} seconds={time.monotonic()-started_upload:.2f}", file=sys.stderr, flush=True)
            elif spec:
                # A replacement runner advances the generation on the same
                # immutable binding before any further mutations.
                receipt = self.panel(job, 'uploads', {'assetId': job['asset_id'], 'workId': job['id'], 'generation': job['generation'], 'sha256': job['sha256'], 'upload': spec})
            if STAGES.index(job.get('stage','queued')) <= STAGES.index('uploaded'):
                self.checkpoint(job, 'uploaded', objectKey=receipt['objectKey'])
            if receipt['status'] != 'registered':
                self.check_stop(cancel)
                self.checkpoint(job, 'registering')
                receipt = self.panel(job, 'uploads/' + upload_id + '/registration', {})
            media_id = receipt.get('mediaId')
            if not media_id or receipt['uploadId'] != upload_id or receipt['assetId'] != job['asset_id']:
                raise RemoteError(409, 'registration_receipt_mismatch')
            if STAGES.index(job.get('stage','queued')) <= STAGES.index('registered'):
                self.checkpoint(job, 'registered', mediaId=media_id, objectKey=receipt['objectKey'], metadataRevision=receipt['metadataRevision'])
            if (job.get('reference_code') or job.get('metadata_version')) and job.get('metadata_version', 0) != job.get('metadata_synced_version', -1):
                self.api('/jobs/' + job['id'] + '/sync-metadata', self.binding(job))
            receipt = self.panel(job, 'uploads/' + upload_id)
            if receipt.get('processorStatus') == 'ready':
                self.checkpoint(job, 'completed', mediaId=media_id)
                print('Completed asset ' + job['asset_id'], flush=True)
                return 'completed'
            elif receipt.get('processorStatus') == 'failed':
                raise RemoteError(409, 'processing_failed', 'Media Panel processing failed. The registered media is retained; retry processing in Media Panel.')
            else:
                self.checkpoint(job, 'processing', mediaId=media_id)
                self.api('/jobs/' + job['id'] + '/release', {**self.binding(job), 'outcome': 'processing', 'reason': 'Waiting for Media Panel processing.'})
                return 'processing'
        except StopWork:
            self.release(job, 'retry', 'Worker paused or its time budget ended.')
            return 'retry'
        except RemoteError as error:
            # Persistent authorization, metadata conflicts, or changed file
            # identity require a person; network/server failures can retry.
            dashboard_blocked=error.code=='dashboard_authorization_required'
            blocked=error.status==428 or error.code=='panel_approval_required' or dashboard_blocked
            outcome='blocked' if blocked else 'retry' if error.status>=500 or error.status==429 else 'failed'
            code='dashboard_authorization_required' if dashboard_blocked else 'panel_approval_required' if blocked else error.code
            self.release(job,outcome,code)
            safe_code=code if code in {'dashboard_authorization_required','panel_approval_required','metadata_conflict','processing_failed','source_changed','ambiguous_output','receipt_mismatch','registration_receipt_mismatch','storage_upload_failed','download_incomplete','source_settings_invalid','source_resolution_failed','source_download_failed','source_browser_missing','source_browser_closed','source_navigation_interrupted','source_page_unavailable','source_access_challenge','source_access_blocked','source_control_missing','source_link_missing','source_storage_insufficient','source_not_video','source_timeout','source_connection_failed','source_quality_unavailable','source_ambiguous_media','source_resolve_403','source_redirect_403','source_http_403','source_http_404','source_http_410','source_http_429','source_http_500','source_http_502','source_http_503','source_http_504','source_http_failed','unsafe_download_destination'} else 'request_failed'
            asset=job['asset_id'] if re.fullmatch(r'[0-9a-fA-F-]{36}',str(job.get('asset_id') or '')) else 'unknown'
            stage=job.get('stage') if job.get('stage') in STAGES else 'unknown'
            operation=error.operation if error.operation in {'claim_transfer','sync_metadata','checkpoint','destination','heartbeat','release','panel_upload_status','panel_create_upload','panel_upload_part_grant','panel_complete_upload','panel_registration','validate_source','resolve_source','download_source'} else 'transfer'
            print('Flow transfer '+outcome+' asset='+asset+' stage='+stage+' operation='+operation+' code='+safe_code+' HTTP '+str(error.status),file=sys.stderr,flush=True)
            if dashboard_blocked:print('Reconnect Nileframe Dashboard in Flow Connections to resume synchronization. Existing uploaded media is retained.',file=sys.stderr,flush=True)
            elif blocked:print('Approve Flow on the destination Media Panel before retrying this transfer.',file=sys.stderr,flush=True)
            return outcome
        except Exception as error:
            self.release(job, 'retry', type(error).__name__)
            report_failure(error,phase='processing a transfer')
            return 'retry'
        finally:
            finished.set()
            monitor.join(timeout=2)

    def release(self, job, outcome, reason):
        try:
            self.api('/jobs/' + job['id'] + '/release', {**self.binding(job), 'outcome': outcome, 'reason': reason})
        except Exception:
            # Lease expiry is the durable recovery path if the API is down.
            pass

    def runner_console(self):
        # This isolated tab never navigates, loads network content or shares
        # a profile with a site. Closing it returns the worker to its queue.
        try:
            with _source_browser('Runner',15000) as browser:
                context=browser['context']
                context.set_offline(True)
                page=browser['page']
                page.set_content("""<!doctype html><meta charset=utf-8><title>Flow runner</title>
<style>body{background:#121519;color:white;font:22px system-ui;display:grid;place-items:center;height:95vh}main{width:650px}p{color:#bac4ce}button{padding:16px 24px;border:0;border-radius:10px;font:inherit;margin-right:12px;cursor:pointer}button:focus{outline:4px solid #589bea}</style>
<main><p>Nileframe Flow / Chrome</p><h1>Runner connected</h1>
<p id="status">Test the pointer or keyboard here. Return to the queue to browse sources or transfer files.</p>
<button onclick="document.querySelector('#status').textContent='Input received by Chrome.'">Test input</button>
<button onclick="document.querySelector('main').id='finished'">Return to queue</button></main>""")
                _manual_source_verification(page,'Runner','#finished',deadline=min(self.deadline-45,time.monotonic()+120))
        finally:
            close_source_browser()

    @_with_worker_verification
    def run(self, once=False):
        outcomes={key:0 for key in ['completed','processing','blocked','failed','retry']}
        if self.purpose == 'browse' and not self.shared_worker:
            warm_until = time.monotonic() + self.browse_idle_seconds
            if valid_epoch(self.browse_idle_until):
                warm_until = epoch_deadline(self.browse_idle_until, self.browse_idle_seconds)
            while not self.stop.is_set() and time.monotonic() < self.deadline - 45:
                try:
                    state = self.api('/browse/claim', {})
                    if state.get('desktop'):
                        self.runner_console()
                        if once:return outcomes
                        continue
                    authoritative = valid_epoch(state.get('idleUntil'))
                    if authoritative:
                        warm_until = epoch_deadline(state['idleUntil'], self.browse_idle_seconds)
                    task = state.get('task')
                    if task:
                        self.browse(task)
                        if not authoritative:
                            warm_until = time.monotonic() + self.browse_idle_seconds
                        if once:
                            return outcomes
                        continue
                except Exception as error:
                    retryable = isinstance(error, (OSError, urllib.error.URLError)) or isinstance(error, RemoteError) and (error.status == 429 or error.status >= 500)
                    if not retryable or once:
                        raise
                    report_failure(error, phase='claiming a source page in Flow')
                remaining = min(warm_until, self.deadline - 45) - time.monotonic()
                if once or remaining <= 0:
                    return outcomes
                close_source_browser(idle_only=True)
                self.stop.wait(min(3, remaining))
            return outcomes
        while not self.stop.is_set() and time.monotonic() < self.deadline - 45:
            try:
                if self.shared_worker:
                    page = self.api('/browse/claim', {})
                    if page.get('desktop'):
                        self.runner_console()
                        if once:return outcomes
                        continue
                    if page.get('task'):
                        self.browse(page['task'])
                        if once:
                            return outcomes
                        continue
                metadata = self.api('/metadata/claim', {})
                if metadata.get('task'):
                    self.lookup_metadata(metadata['task'])
                scan = self.api('/scans/claim', {}).get('scan')
                if scan:
                    self.scan(scan)
                result = self.api('/claim', {'workerId': self.worker_id})
            except Exception as error:
                retryable = isinstance(error, (OSError, urllib.error.URLError)) or isinstance(error, RemoteError) and (error.status == 429 or error.status >= 500)
                if not retryable or once:
                    raise
                if self.claim_retry_deadline is None:
                    self.claim_retry_deadline = time.monotonic() + 300
                report_failure(error, phase='claiming transfer work in Flow')
                remaining = min(self.claim_retry_deadline, self.deadline - 45) - time.monotonic()
                if remaining <= 0:
                    raise
                self.stop.wait(min(3, remaining))
                continue
            self.claim_retry_deadline = None
            if not result.get('job'):
                if once:
                    return outcomes
                if metadata.get('task') or scan or result.get('hasAuxiliary'):
                    continue
                if self.shared_worker and valid_epoch(page.get('idleUntil')) and page['idleUntil'] > time.time():
                    close_source_browser(idle_only=True)
                    self.stop.wait(3)
                    continue
                if valid_epoch(result.get('nextWakeAt')) and 0 < result['nextWakeAt'] - time.time() <= 300:
                    remaining = min(epoch_deadline(result['nextWakeAt'], 300), self.deadline - 45) - time.monotonic()
                    if remaining > 0:
                        self.stop.wait(min(30, remaining))
                        continue
                return outcomes
            outcome=self.process(result['job'])
            if outcome in outcomes:outcomes[outcome]+=1
            if once:
                return outcomes
        return outcomes

    @_with_worker_verification
    def lookup_metadata(self, task):
        # The control claim lasts 240 seconds. Leave time for parsing and its
        # acknowledgement even when many providers or profiles time out.
        token=_metadata_deadline.set(min(time.monotonic()+200,getattr(self,'deadline',float('inf'))-30))
        try:self._lookup_metadata(task)
        finally:_metadata_deadline.reset(token)

    def _lookup_metadata(self, task):
        task = dict(task)
        explicit_selection='metadataSystem' in task or 'selectedProviders' in task
        system=task.get('metadataSystem')
        selected=None
        def selection_error(message):
            self.api('/metadata/'+task['id']+'/result',{'claimToken':task['claimToken'],'candidates':[],
                     'errors':[{'provider':'metadata-selection','error':message}]})
        if explicit_selection:
            providers=task.get('selectedProviders')
            if not isinstance(system,str) or system not in {'jav','source','by-source'}:
                selection_error('Unsupported metadata system.');return
            if not isinstance(providers,list) or any(not isinstance(provider,str) or provider not in METADATA_PROVIDERS for provider in providers):
                selection_error('Unsupported metadata provider selection.');return
            selected=frozenset(providers)
            if system in {'jav','by-source'} and not selected:
                selection_error('Select at least one JAV metadata provider.');return
            if system=='source' and selected:
                selection_error('Source-page metadata does not accept JAV metadata providers.');return
        scope=task.get('lookupProviders')
        if scope is not None and scope not in (['jav321'],['saved-text'],['avdanyu'],['release-cohort']):
            if explicit_selection:selection_error('Unsupported metadata lookup scope.');return
            raise ValueError('Unsupported metadata lookup scope')
        if explicit_selection and system=='source' and scope is not None:
            selection_error('Source-page metadata cannot run a JAV metadata repair.');return
        custom_provider=custom_provider_for_url(task.get('sourceUrl','')) if scope is None or explicit_selection else None
        source_provider = custom_provider if scope is None and system!='jav' else None
        if explicit_selection and system=='source' and not source_provider:
            selection_error('Source-page metadata is unavailable for this URL.');return
        if explicit_selection and system=='by-source' and custom_provider and scope is not None:
            selection_error('This source page cannot run a JAV metadata repair.');return
        if explicit_selection and system=='jav':
            release=task.get('referenceCode')
            normalized=re.sub('[\u2010\u2011\u2013\u2014_]', '-',unicodedata.normalize('NFKC',release)).strip().upper() if isinstance(release,str) else ''
            if not normalized or infer_reference_code(normalized)!=normalized:
                selection_error('JAV metadata requires an explicit Release code.');return
            task['referenceCode']=normalized
        if source_provider:
            try:
                value = custom_source_metadata(source_provider,task['sourceUrl'],deadline=_metadata_deadline.get())
                value['referenceCode'] = task.get('referenceCode','')
                for proof in value['provenance'].values(): proof['referenceCode'] = value['referenceCode']
                payload = {'claimToken':task['claimToken'],'candidates':[value],'errors':[]}
            except StopWork:
                raise
            except RemoteError:
                raise
            except Exception as error:
                payload = {'claimToken':task['claimToken'],'candidates':[],
                           'errors':[{'provider':'source-'+source_provider.lower(),'error':custom_download_failure(error)}]}
            self.api('/metadata/'+task['id']+'/result',payload)
            return
        repair=scope==['release-cohort']
        try:target=_release_target(task['referenceCode'],task.get('contentIdentity')) if repair else task.get('contentIdentity')
        except (ValueError,TypeError,KeyError):
            if not explicit_selection:raise
            selection_error('JAV metadata repair requires a verified target release identity.');return
        page=resolution=None
        if task.get('sourceUrl') and scope is None and system!='jav':
            try:
                address = task['sourceUrl']
                host = checked_url(address).hostname
                try: page = jav_source_page(address,host,15)
                except (StopWork,RemoteError):raise
                except Exception:
                    if not source_url_reference_code(address) and not target: raise
                    page = ''
                resolution = reference_from_source_record(address, str(page))
                if resolution['status']=='unavailable' and target and task.get('metadataVersion',0)>0:
                    # Old download links can expire or have no catalogue ID.
                    # Continue this same claim only with fresh distributor proof.
                    # Explicit conflicts and first-time guesses never take this path.
                    target=_release_target(task['referenceCode'],target)
                    scope=['release-cohort']
                    repair=True
                elif resolution['status'] != 'verified':
                    raise ValueError('The source page did not expose one explicit release identifier.')
                else:
                    reply = self.api('/metadata/' + task['id'] + '/reference', {
                        'claimToken': task['claimToken'], 'sourceUrl': address,
                        'referenceCode': resolution['referenceCode'], 'expectedReferenceCode': task.get('referenceCode', ''),
                        'expectedVersion': task['metadataVersion'], 'evidence': resolution['identifiers'][resolution['referenceCode']]})
                    task['referenceCode'] = reply['referenceCode']
            except StopWork:raise
            except Exception as error:
                if isinstance(error,RemoteError) and resolution is None:raise
                if isinstance(error, RemoteError) and error.status == 409:
                    try:
                        self.api('/metadata/' + task['id'] + '/result', {'claimToken': task['claimToken'], 'candidates': [], 'errors': [{'provider': 'source-identifier', 'error': 'The source record reports ' + resolution['referenceCode'] + '. Review the reference code before replacing reviewed metadata.'}]})
                    except RemoteError as changed:
                        if changed.status != 409: raise
                    return
                self.api('/metadata/' + task['id'] + '/result', {'claimToken': task['claimToken'], 'candidates': [], 'errors': [{'provider': 'source-identifier', 'error': 'No unambiguous release identity could be established. Check the source and reference code.'}]})
                return
        if explicit_selection and (not isinstance(task.get('referenceCode'),str) or not task['referenceCode'] or infer_reference_code(task['referenceCode'])!=task['referenceCode'].upper()):
            selection_error('JAV metadata requires an explicit Release code.');return
        text_hints=task.get('textHints',[])
        if selected is not None and isinstance(text_hints,list):
            text_hints=[hint for hint in text_hints if isinstance(hint,dict) and hint.get('provider') in selected]
        candidates, errors = ([] if scope==['avdanyu'] or repair else metadata_text_candidates(task['referenceCode'],text_hints)), []
        overall_deadline = _metadata_deadline.get()
        # Slow optional catalogs must not consume the time needed to resolve
        # credited identities and translate an already fetched synopsis.
        provider_deadline = min(time.monotonic() + 135, overall_deadline - 65) if overall_deadline is not None else time.monotonic() + 135
        lookups=[('libredmm', libredmm_metadata),('r18dev',lambda code:r18dev_metadata(code,lookup={'content_id':target['contentId']}) if repair else r18dev_metadata(code,identity=next((item for item in candidates if item['provider']=='libredmm'),None))),
                                 ('avdanyu',lambda code:avdanyu_metadata(code,content_identity=task.get('contentIdentity')) if scope==['avdanyu'] else avdanyu_metadata(code,identity=avdanyu_identity_candidate(code,candidates))),
                                 ('jav321',jav321_metadata),('javdatabase',lambda code:english_catalog_metadata(code,'javdatabase')),('javmost',lambda code:english_catalog_metadata(code,'javmost')),('avchecker',avchecker_metadata),
                                 ('javtrailers',lambda code:javtrailers_metadata(code,next((item for item in candidates if item['provider']=='libredmm'),None))),
                                 ('javlibrary', javlibrary_metadata), ('javdb', lambda code:javdb_with_hints(code,[] if repair else task.get('providerHints',{}).get('javdb',[]))), ('javbus', javbus_metadata),('javguru',javguru_metadata)]
        # These identifiers have dedicated catalogs. A partial match on the
        # date or product number in an unrelated catalog is not evidence.
        if scope is None:
            requested=task['referenceCode'].upper()
            if re.fullmatch(r'FC2-PPV-\d{5,10}',requested):
                candidates=[]
                lookups=[('fc2',fc2_metadata)]
            elif re.fullmatch(r'(?:MUSUME-\d{6}-\d{2}|PACOPACOMAMA-\d{6}-\d{3})',requested):
                candidates=[]
                lookups=[('10musume' if requested.startswith('MUSUME-') else 'pacopacomama',studio_release_metadata)]
        lookups=[(provider,lookup) for provider,lookup in lookups if (selected is None or provider in selected) and (scope is None or repair or provider in scope)]
        if selected is not None and not lookups and not candidates:
            errors.append({'provider':'metadata-selection','error':'No selected metadata provider is compatible with this Release and lookup scope.'})
        for provider, lookup in lookups:
            if provider=='avdanyu' and scope is None and avdanyu_identity_candidate(task['referenceCode'],candidates) is None:
                if selected is not None:errors.append({'provider':provider,'error':'This provider requires a verified release identity from a selected provider.'})
                continue
            phase_budget = _metadata_deadline.set(provider_deadline)
            try:
                _phase.set('looking up reference-code metadata')
                candidates.append(lookup(task['referenceCode']))
            except Exception as error:
                provider_warning(provider,task['referenceCode'],error)
                reason = type(error).__name__
                if isinstance(error, urllib.error.HTTPError):
                    reason = 'Provider request failed (HTTP ' + str(error.code) + ').'
                elif isinstance(error, ValueError) and str(error) in {
                    'This code format needs a configured metadata provider',
                    'The provider did not return a recognized metadata page',
                    'The provider did not return one exact reference-code match',
                    'The provider did not return a matching release identifier',
                    'The provider returned a different reference code',
                    'The provider returned no title',
                    'The metadata provider redirected outside trusted hosts',
                }:
                    reason = str(error)
                errors.append({'provider': provider, 'error': reason})
            finally:
                _metadata_deadline.reset(phase_budget)
        if scope is None and task.get('sourceUrl') and not re.match(r'^(?:FC2-PPV|MUSUME|PACOPACOMAMA)-',requested):
            address=task['sourceUrl']
            try:
                host=checked_url(address).hostname
                if system=='jav' and any(host.removeprefix('www.') in hosts for hosts in _NATIVE_JAV.values()):
                    page=jav_source_page(address,host,8)
                own=native_jav_candidate(address,page,requested)
                if own:candidates.append(own)
            except (RemoteError,StopWork):raise
            except Exception:
                errors.append({'provider':'source-page','error':'Source metadata unavailable for this release.'})
        if candidates:
            try:
                cohort=release_cohort(task['referenceCode'],candidates,target,require_fresh_anchor=repair)
                if cohort['evidence']['status']=='unavailable':
                    candidates=[];errors.append({'provider':'release-cohort','error':'Fresh target release identity could not be verified.'})
                else:
                    candidates=cohort['candidates']
                    profile_budget = _metadata_deadline.set(overall_deadline - 35 if overall_deadline is not None else time.monotonic() + 30)
                    try:
                        if candidates:
                            reuse_identity_hints(candidates,[] if repair else task.get('identityHints',[]))
                            if selected is None:enrich_cast_profiles(candidates)
                            else:enrich_cast_profiles(candidates,selected_providers=selected)
                    finally:
                        _metadata_deadline.reset(profile_budget)
                    candidates=[english_metadata(task['referenceCode'],candidates,None if repair else task.get('sourceTitle'),translate_missing=True,protected_cast=text_identity_protection([] if repair else task.get('identityHints',[])),cohort=cohort)]
                if candidates and scope==['avdanyu']:candidates[0]['provider']='avdanyu'
                if candidates and scope==['saved-text'] and not any(field!='referenceCode' for field in candidates[0].get('patch',{})):
                    errors.extend({'provider':'translation','error':row['error']} for row in candidates[0].get('projectData',{}).get('translationErrors',[])[:3])
                    candidates=[]
                if candidates and task.get('sourceUrl') and scope is None and system!='jav':
                    candidates[0].setdefault('projectData', {})['sourceReference'] = resolution
            except Exception as error:
                report_failure(error,phase='validating English metadata')
                candidates=[];errors.append({'provider':'multi-source','error':'Provider fields failed identity or language validation.'})
        elif repair:errors.append({'provider':'release-cohort','error':'Fresh target release identity could not be verified.'})
        result = {'claimToken': task['claimToken'], 'candidates': candidates, 'errors': errors}
        try:
            receipt=self.api('/metadata/' + task['id'] + '/result', result)
            metadata_summary(task['referenceCode'],candidates,receipt)
        except Exception as error:
            if isinstance(error, RemoteError) and error.status == 409:
                return
            report_failure(error, phase='returning metadata to Flow')
            if isinstance(error, RemoteError) and error.status in {400, 413, 415, 422}:
                # Surface a provider/contract failure once, then keep unrelated
                # transfers moving. No candidate fields enter this fallback.
                failure = {'claimToken': task['claimToken'], 'candidates': [], 'errors': [{
                    'provider': 'multi-source', 'error': 'Provider metadata was rejected by Flow (HTTP ' + str(error.status) + ').'
                }]}
                try:
                    receipt=self.api('/metadata/' + task['id'] + '/result', failure)
                    metadata_summary(task['referenceCode'],[],receipt)
                except Exception as failure_error:
                    if not isinstance(failure_error, RemoteError) or failure_error.status != 409:
                        report_failure(failure_error, phase='reporting a metadata lookup failure to Flow')
            # A lost response or network outage leaves the lease to expire.

    @_with_worker_verification
    def browse(self, task):
        finished=threading.Event();cancel=threading.Event()
        def heartbeat():
            while not finished.wait(20):
                if self.stop.is_set():cancel.set();return
                try:self.api('/browse/'+task['id']+'/heartbeat',{'claimToken':task['claimToken']})
                except RemoteError as error:
                    if error.status in {401,403}:self.stop.set()
                    if error.status in {401,403,409}:cancel.set();return
                except Exception:pass  # A later heartbeat/result still has to prove the live claim.
        keeper=threading.Thread(target=heartbeat,daemon=True,name='flow-browse-heartbeat')
        keeper.start()
        try:
            _phase.set('fetching a source listing')
            deadline=min(self.deadline-30,time.monotonic()+480)
            result = browse_listing(task, cancel_check=lambda:self.stop.is_set() or cancel.is_set(), deadline=deadline)
        except StopWork:
            return
        except Exception as error:
            report_failure(error, phase='fetching a source listing')
            provider=task.get('provider') if task.get('provider') in CUSTOM_SOURCE_SITES else 'catalog'
            safe=source_browse_failure(error)
            print('Flow browse failure provider='+provider+' detail='+safe, file=sys.stderr, flush=True)
            result = {'items': [], 'hasNext': False, 'nextOffset': None, 'error': safe}
        finally:
            finished.set();keeper.join(timeout=1)
        if cancel.is_set():return
        try:
            self.api('/browse/' + task['id'] + '/result', {'claimToken': task['claimToken'], **result})
        except Exception as error:
            if isinstance(error, RemoteError) and error.status == 409:
                return
            if isinstance(error, RemoteError) and error.status in {401, 403}:
                raise
            report_failure(error, phase='returning a source page to Flow')
            if isinstance(error, RemoteError) and error.status in {400, 413, 415, 422}:
                failure = {'claimToken': task['claimToken'], 'items': [], 'hasNext': False, 'nextOffset': None,
                           'error': 'Flow rejected this source listing (HTTP ' + str(error.status) + ').'}
                try:
                    self.api('/browse/' + task['id'] + '/result', failure)
                except Exception as failure_error:
                    if isinstance(failure_error, RemoteError) and failure_error.status in {401, 403}:
                        raise
                    if not isinstance(failure_error, RemoteError) or failure_error.status != 409:
                        report_failure(failure_error, phase='reporting a source listing failure to Flow')
            # A lost response leaves the bounded page lease as the recovery path.

    def scan(self, scan):
        try:
            provider = scan['provider']
            custom = provider in CUSTOM_SOURCE_SITES
            browser = None
            category = scan.get('category', 'latest')
            category_url = scan.get('categoryUrl')
            if custom:
                if category == 'latest':
                    category = 'feed:latest'
                if category.startswith('category:') and not category_url:
                    category_url = next((item['url'] for item in _custom_categories(
                        provider, cancel_check=self.stop.is_set, deadline=self.deadline - 60
                    ) if item['id'] == category), None)
                if category.startswith('category:') and not category_url:
                    raise ValueError('Watcher category is no longer available at the source')
            else:
                from uav_downloader.apps.watch_categories import SITES, find_target, iter_targets
                if provider not in {'JableTV','MissAV','SupJav'}:raise ValueError('Unknown source provider')
                browser = SITES[provider]['browser']
                if category == 'latest':
                    preferred = 'feed:latest' if provider in {'JableTV', 'MissAV', 'SupJav'} else None
                    target = find_target(provider, preferred) if preferred else None
                    target = target or next(iter(iter_targets(provider)))
                else:
                    target = find_target(provider, category)
                if not target:
                    raise ValueError('Unknown watcher category')
            fingerprints = set()
            first_page_urls = []
            known = set(scan.get('knownUrls') or [])
            for page in range(1, 11):
                if self.stop.is_set() or time.monotonic() > self.deadline - 60:
                    raise StopWork()
                if custom:
                    rows, offset, has_next = [], 0, False
                    while True:
                        result = custom_browse_listing({
                            'provider': provider, 'category': category,
                            'query': category_url or '', 'page': page, 'offset': offset,
                        }, cancel_check=self.stop.is_set, deadline=self.deadline - 60)
                        rows.extend(result['items'])
                        has_next = result['hasNext']
                        next_offset = result['nextOffset']
                        if next_offset is None:
                            break
                        if next_offset <= offset:
                            raise ValueError('Watcher pagination did not advance')
                        offset = next_offset
                else:
                    base = target['url']
                    url = (base + ('&' if '?' in base else '?') + 'sort_by=post_date&from=' + str(page)) if provider == 'JableTV' else browser.page_url(base, page) if page > 1 else base
                    rows = _native_listing(provider,browser,url,cancel_check=self.stop.is_set,deadline=self.deadline-60)
                    has_next = getattr(rows, 'has_next', True)
                if custom and page == 1:
                    first_page_urls = list(dict.fromkeys(row['url'] for row in rows))[:100]
                fingerprint = tuple(sorted(row.get('url', '') for row in rows))
                if not rows or fingerprint in fingerprints:
                    break
                fingerprints.add(fingerprint)
                items, historical = [], 0
                last_report = time.monotonic()
                for row in (rows if custom else rows[:100]):
                    if self.stop.is_set() or time.monotonic() > self.deadline - 60:
                        raise StopWork()
                    if len(items) >= 10 or time.monotonic() - last_report >= 30:
                        self.api('/scans/' + scan['id'] + '/result', {'claimToken': scan['claimToken'], 'items': items, 'complete': False})
                        items = []
                        last_report = time.monotonic()
                    if custom and row['url'] in known:continue
                    try:
                        if custom:
                            value = row.get('publishedAt')
                            published = value if type(value) is int else parse_date(value)
                            if published is None and page==1:
                                if provider=='HQPorner':
                                    published=hq_publication_date(row['url'],deadline=self.deadline-60)
                                elif provider in {'RexPorn','FullPorn'}:
                                    detail=_custom_detail(provider,row['url'],cancel_check=self.stop.is_set,deadline=min(self.deadline-60,time.monotonic()+30))
                                    published=_source_publication_marker(detail)
                        else:
                            published = published_date(row, browser)
                    except StopWork:
                        if not custom or self.stop.is_set() or time.monotonic()>=self.deadline-60:raise
                        published = None
                    except Exception:
                        published = None
                    if published is not None and published < scan['baseline']:
                        historical += 1
                    items.append({'url': row['url'], 'title': (row.get('title') or row['url'])[:200],
                                  'referenceCode': '' if custom else infer_reference_code(row['url'], row.get('title') or ''), 'publishedAt': published})
                self.api('/scans/' + scan['id'] + '/result', {'claimToken': scan['claimToken'], 'items': items, 'complete': False})
                if custom and (any(row['url'] in known for row in rows) or not any(row.get('publishedAt') is not None for row in rows)):
                    break
                if historical == len(rows) or has_next is False:
                    break
            completed = {'claimToken': scan['claimToken'], 'items': [], 'complete': True}
            if custom:completed['firstPageUrls']=first_page_urls
            self.api('/scans/' + scan['id'] + '/result',completed)
        except Exception as error:
            if isinstance(error, RemoteError) and error.status == 409:
                return
            try:
                self.api('/scans/' + scan['id'] + '/result', {'claimToken': scan['claimToken'], 'items': [], 'complete': True, 'error': source_browse_failure(error) if scan.get('provider') in CUSTOM_SOURCE_SITES else type(error).__name__})
            except RemoteError as stopped:
                if stopped.status != 409:
                    raise

def identity_request(url, token=None, data=None, *, expected_origin=None):
    """Retry only transient identity-service failures; never replay authorization errors."""
    for attempt in range(3):
        try:
            return json_request(url, token, data, expected_origin=expected_origin)
        except (OSError, urllib.error.URLError, RemoteError) as error:
            retryable = isinstance(error, (OSError, urllib.error.URLError)) or (
                isinstance(error, RemoteError) and (error.status in {408, 429} or error.status >= 500)
            )
            if not retryable or attempt == 2:
                raise
            print('Runner identity request temporarily unavailable; retrying.', file=sys.stderr, flush=True)
            time.sleep(1 << attempt)


def runtime_token(origin, account_id):
    if os.environ.get('FLOW_WORKER_TOKEN'):
        return os.environ['FLOW_WORKER_TOKEN']
    audience = urllib.parse.quote(origin, safe='')
    _phase.set('requesting the GitHub runner identity')
    oidc = identity_request(os.environ['ACTIONS_ID_TOKEN_REQUEST_URL'] + '&audience=' + audience,
                            os.environ['ACTIONS_ID_TOKEN_REQUEST_TOKEN'])['value']
    _phase.set('exchanging the GitHub identity with Flow')
    result = identity_request(origin + '/api/worker/exchange', data={'accountId': account_id, 'assertion': oidc}, expected_origin=origin)
    if result.get('scheduled'):
        raise SystemExit(0)
    return result['token']

def main():
    _phase.set('reading worker configuration')
    origin = os.environ['FLOW_URL'].rstrip('/')
    worker = Worker(origin, runtime_token(origin, os.environ.get('FLOW_ACCOUNT_ID', '')), os.environ.get('FLOW_DOWNLOAD_DIR', './flow-cache'),
                    allow_loopback=os.environ.get('FLOW_SAMPLE_MODE') == '1', max_seconds=int(os.environ.get('FLOW_MAX_SECONDS', '2700')))
    probe = '--probe' in sys.argv
    try:
        state = worker.initial_state()
        worker.shared_worker = state.get('sharedWorker') is True
        if state.get('purpose') in {'browse', 'transfer'}:
            worker.purpose = state['purpose']
        if type(state.get('idleSeconds')) is int and state['idleSeconds'] > 0:
            worker.browse_idle_seconds = min(3600, state['idleSeconds'])
        if valid_epoch(state.get('idleUntil')):
            worker.browse_idle_until = state['idleUntil']
        if probe:
            ready = state['hasWork']
            # Flow owns the due-work decision for both transfer and browse
            # runners; browse quality tasks for JoysPorn/RexPorn need the same
            # Chromium runtime as their later transfer tasks.
            browser_required = bool(ready and state.get('browserRequired') is True)
            if os.environ.get('GITHUB_OUTPUT'):
                with open(os.environ['GITHUB_OUTPUT'], 'a', encoding='utf-8') as output:
                    output.write('has_work=' + str(ready).lower() + '\n')
                    output.write('browser_required=' + str(browser_required).lower() + '\n')
            print('Queued work is available.' if ready else 'No work is due.', flush=True)
            return
        for name in ('SIGINT', 'SIGTERM'):
            signal.signal(getattr(signal, name), lambda *_: worker.stop.set())
        outcomes=worker.run(once='--once' in sys.argv)
        summary='Flow transfer outcomes '+', '.join(key+'='+str(value) for key,value in outcomes.items())
        print(summary,flush=True)
        if os.environ.get('GITHUB_STEP_SUMMARY'):
            with open(os.environ['GITHUB_STEP_SUMMARY'],'a',encoding='utf-8') as output:output.write(summary+'\n')
        return 1 if outcomes['failed'] else 0
    finally:
        if not probe:
            phase = _phase.get()
            worker.claim_retry_deadline = None
            try:
                worker.api('/retire', {})
            except Exception as error:
                report_failure(error, phase='retiring the finite runner in Flow')
            finally:
                _phase.set(phase)

def _finish_source_session():
    close_source_browser()
    folders=getattr(_SOURCE_BROWSER,'folders',{})
    _SOURCE_BROWSER.folders={}
    for folder in folders.values():folder.cleanup()


def entrypoint():
    try:
        return main() or 0
    except Exception as error:
        report_failure(error)
        return 1
    finally:
        _finish_source_session()


if __name__ == '__main__':
    raise SystemExit(entrypoint())
