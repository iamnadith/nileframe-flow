"""Finite Nileframe Flow runner. Media bytes go directly to panel storage.

The control API owns durable state; this directory is only a local cache.
No source-site credentials, signed URLs or access tokens are logged.
"""
from __future__ import annotations
import base64
from contextvars import ContextVar
import hashlib
import http.client
import json
import mimetypes
import os
from pathlib import Path
import shutil
import re
from datetime import datetime, timezone
import signal
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import unicodedata

STAGES = ['queued', 'downloading', 'downloaded', 'uploading', 'uploaded', 'registering', 'registered', 'processing', 'completed']
METADATA_PROVIDERS = frozenset({'r18dev','libredmm','javtrailers','javlibrary','javdb','javbus'})
_libredmm_request_lock=threading.Lock()
_libredmm_last_request=None

def infer_reference_code(*values):
    texts = [re.sub('[\u2010\u2011\u2013\u2014_]', '-', unicodedata.normalize('NFKC', urllib.parse.unquote(str(value or ''))).upper()) for value in values]
    # Prefer a full FC2 identifier across both title and URL before generic prefixes.
    for text in texts:
        found = re.search(r'(?:^|[^A-Z0-9])FC2[-\s]*(?:PPV[-\s]*)?(\d{5,10})(?![A-Z0-9])', text)
        if found:
            return 'FC2-PPV-' + found.group(1)
    for text in texts:
        found = re.search(r'(?:^|[^A-Z0-9])([A-Z]{2,12})[-\s]?(\d{2,8})(?![A-Z0-9])', text)
        if found:
            return found.group(1) + '-' + found.group(2)
    return ''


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

def public_html(url, *, allowed_hosts=None, language=None, as_json=False, timeout=15):
    deadline=time.monotonic()+timeout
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
    request = urllib.request.Request(url, headers=headers)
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

def javdb_metadata(code, html=None, source_url=None):
    """Read a public JavDB detail reached through an exact-code search result."""
    from bs4 import BeautifulSoup
    if not re.fullmatch(r'[A-Za-z0-9_-]{2,80}', code):
        raise ValueError('This code format needs a configured metadata provider')
    hosts = {'javdb.com', 'www.javdb.com'}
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
    fields = {}
    for block in panel.select('.panel-block'):
        label, value = block.select_one('strong'), block.select_one('.value')
        if label and value:
            fields[label.get_text(' ', strip=True).rstrip(':：').lower()] = value
    def field(*labels):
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
            names = list(dict.fromkeys(bounded_text(a.get_text(' ', strip=True), 80) for a in value.select('a') if a.get_text(' ', strip=True)))[:1024 if name=='performers' else 24]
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
            if record.get(key+'_is_machine_translation') is True or not latin_text(value):continue
            patch[target]=value
            break


def r18dev_metadata(code, lookup=None, detail=None):
    if not re.fullmatch(r'[A-Za-z0-9_-]{2,80}',code):
        raise ValueError('This code format needs a configured metadata provider')
    root='https://r18.dev/videos/vod/movies/detail/-/'
    hosts={'r18.dev','www.r18.dev'}
    lookup=lookup if lookup is not None else public_html(root+'dvd_id='+urllib.parse.quote(code,safe='')+'/json',allowed_hosts=hosts,as_json=True,language='en')
    content=lookup.get('content_id') if isinstance(lookup,dict) else None
    if not isinstance(content,str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,120}',content):
        raise ValueError('The provider did not return a matching release identifier')
    source=root+'combined='+content+'/json'
    detail=detail if detail is not None else public_html(source,allowed_hosts=hosts,as_json=True,language='en')
    if not isinstance(detail,dict) or str(detail.get('dvd_id') or '').strip().upper()!=code.strip().upper() or detail.get('content_id')!=content:
        raise ValueError('The provider did not return a matching release identifier')
    original={'title':str(detail.get('title_ja') or detail.get('title_en') or ''),'studio':str(detail.get('maker_name_ja') or ''),'performers':[],
              'tags':[str(v.get('name_ja') or '') for v in (detail.get('categories') or []) if isinstance(v,dict)],'categories':[str(v.get('name_ja') or v.get('name_en') or '') for v in (detail.get('categories') or []) if isinstance(v,dict)]}
    patch={'referenceCode':str(detail['dvd_id'])}
    official=bool(detail.get('title_en')) and detail.get('title_en_is_machine_translation') is False and latin_text(detail['title_en'])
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
    project={'referenceCode':str(detail['dvd_id']),'contentId':content,'releaseDate':detail.get('release_date'),'durationMinutes':detail.get('runtime_mins'),'original':original,'entities':entities,'englishTitleVerified':official}
    for kind,prefix in [('series','series'),('label','label')]:
        if detail.get(prefix+'_name_en') or detail.get(prefix+'_name_ja'):project[kind]=detail.get(prefix+'_name_en') or detail[prefix+'_name_ja']
    directors=[entity['name'] for entity in entities if entity['kind']=='director']
    if directors:project['director']=', '.join(directors)
    descriptive_fields(patch,project,detail)
    provenance={key:{'provider':'r18dev','referenceCode':str(detail['dvd_id']),'sourceUrl':source,
                     'fetchedAt':datetime.now(timezone.utc).isoformat().replace('+00:00','Z')} for key in patch}
    project['fieldProvenance']={key:provenance['referenceCode'].copy() for key in ['releaseDate','durationMinutes','director','series','label'] if project.get(key)}
    return {'provider':'r18dev','referenceCode':str(detail['dvd_id']),'patch':patch,'provenance':provenance,'projectData':project}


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
    def dmm_id(entity):
        value=(entity.get('externalIds') or {}).get('dmm')
        if not value and entity.get('provider') in {'r18dev','libredmm'}:value=entity.get('sourceId')
        return str(int(value)) if isinstance(value,str) and re.fullmatch(r'[0-9]{1,20}',value) and int(value)>0 else None
    performers=[entity for entity in entities.values() if entity.get('kind')=='performer']
    native_ids={}
    for entity in performers:
        native=entity.get('originalName') or entity['name'];identity=dmm_id(entity)
        if identity:
            for value in [native,entity['name'],*entity.get('aliases',[])]:
                if isinstance(value,str) and value.strip():native_ids.setdefault(name_key(value),set()).add(identity)
    ambiguous={name_key(value) for value in ambiguous_names}
    ambiguous.update(native for native,ids in native_ids.items() if len(ids)>1)
    proofs={candidate['provider']:candidate.get('provenance',{}).get('performers') or candidate.get('provenance',{}).get('referenceCode') for candidate in candidates}
    people={};own_names={}
    def add(key, name, native, aliases, provider, identity=None, entity=None):
        if not isinstance(name,str) or not name.strip():return
        name=bounded_text(name.strip(),80)
        person=people.setdefault(key,{'name':name,'originalNames':[],'aliases':[],'sources':[]})
        if latin_text(name) and not latin_text(person['name']):person['name']=name
        for value in [native,*aliases,name]:
            if isinstance(value,str) and value.strip() and value not in person['aliases']:person['aliases'].append(value)
        if isinstance(native,str) and native and native not in person['originalNames']:person['originalNames'].append(native)
        proof=proofs.get(provider) or {}
        source={'provider':provider,**({'sourceId':identity} if identity else {}),**{field:proof[field] for field in ['referenceCode','sourceUrl','fetchedAt'] if field in proof}}
        if source not in person['sources']:person['sources'].append(source)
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
    cast=list(people.values())
    for person in cast:person['englishAvailable']=latin_text(person['name'])
    return cast,bool(ambiguous)


def clean_cast_title(title, cast):
    """Remove full credited names; never infer first names or translate text."""
    if not isinstance(title,str):return '',[]
    cleaned=unicodedata.normalize('NFKC',title);removed=[]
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


def english_metadata(code,candidates,source_title=None):
    patch={};provenance={};entities={};original={};originals={};provider_data={};extras={};extra_proof={};untranslated=set();translated=set();notes=[];partial_lists=set()
    title_candidates=[]
    profile_names={};profile_candidates={};profile_lookups=[];max_cast_count=0;credited_identities={}
    for candidate in candidates:
        for entity in candidate.get('projectData',{}).get('entities',[]):
            if entity.get('kind')=='performer':
                native=entity.get('originalName') or entity.get('name')
                if isinstance(native,str):credited_identities.setdefault((entity.get('provider'),native),set()).add(entity.get('sourceId'))
        for lookup in candidate.get('projectData',{}).get('performerLookups',[]):
            profile_lookups.append(lookup)
            if lookup.get('provider')=='javtrailers' and lookup.get('status')=='verified' and latin_text(lookup.get('name')) and isinstance(lookup.get('originalName'),str):
                profile_candidates.setdefault(lookup['originalName'],set()).add((lookup.get('sourceId'),lookup['name']))
    ambiguous_profiles={native for native,values in profile_candidates.items() if len(values)!=1}
    ambiguous_profiles.update(native for (_,native),ids in credited_identities.items() if len(ids)>1)
    profile_names={native:next(iter(values))[1] for native,values in profile_candidates.items() if len(values)==1 and native not in ambiguous_profiles}
    for candidate in candidates:
        if str(candidate.get('referenceCode','')).upper()!=code.upper():
            raise ValueError('The provider returned a different reference code')
        data=candidate.get('projectData') or {};raw=candidate.get('patch') or {}
        provider_data[candidate['provider']]={k:v for k,v in data.items() if k not in {'entities','original'}}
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
            elif value and not original.get(key):original[key]=value
        for entry in data.get('entities',[]):
            key=(entry['kind'],entry['provider'],entry['sourceId'])
            entities.setdefault(key,entry)
        for field,value in raw.items():
            is_list=field in {'performers','tags','categories','contentType'}
            if (field!='performers' and field in patch and (not is_list or field not in partial_lists) and field not in untranslated) or field not in candidate.get('provenance',{}):continue
            complete=True
            if field=='referenceCode':new=code.upper()
            elif field=='title':
                if data.get('englishTitleVerified') is False:continue
                if isinstance(value,str):title_candidates.append((candidate,value))
                continue
            elif field=='studio':
                new=bounded_text(english_alias(value) or value,255)
                complete=latin_text(new)
                if field in patch and not complete:continue
            elif is_list:
                if not isinstance(value,list):continue
                new=list(dict.fromkeys(bounded_text((profile_names.get(v) if isinstance(v,str) and field=='performers' else None) or english_alias(v) or (v if field=='performers' else ''),80) for v in value if english_alias(v) or field=='performers' and isinstance(v,str) and v.strip()))[:128 if field=='performers' else 24]
                source_items=source_original.get(field)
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
            entities[identity]={**entity,'name':name,'nameProvenance':proof,'aliases':list(dict.fromkeys([*entity.get('aliases',[]),entity['name'],entity.get('originalName','')]))[:30]}
    cast,cast_ambiguous=complete_cast(candidates,entities,ambiguous_profiles)
    if cast:
        extras['cast']=cast
        extras['castSummary']={'count':len(cast),'englishNames':sum(person['englishAvailable'] for person in cast),'needsIdentityReview':cast_ambiguous}
        if len(cast)<=128 and not cast_ambiguous:
            patch['performers']=[person['name'] for person in cast]
            contributor=max((candidate for candidate in candidates if candidate.get('provenance',{}).get('performers')),key=lambda item:len(item.get('patch',{}).get('performers',[])),default=None)
            if contributor:provenance['performers']=contributor['provenance']['performers']
            if all(person['englishAvailable'] for person in cast):untranslated.discard('performers');partial_lists.discard('performers')
            else:untranslated.add('performers');partial_lists.add('performers')
        else:
            patch.pop('performers',None);provenance.pop('performers',None);untranslated.add('performers')
            notes.append('Full cast credits are retained. Review cast identity or the panel performer limit before synchronization.')
    for candidate,source in title_candidates:
        title,removed=clean_cast_title(source,cast)
        if not latin_text(title) or title.upper()==code.upper() or physical_edition_title(source):continue
        # Preserve the complete source text; a compact display title is a
        # labelled excerpt, never an invented translation or new movie title.
        if len(title)>120:
            full_title=title
            excerpt=title[:117].rsplit(' ',1)[0].rstrip(' ,;:-')
            if len(excerpt)<40:excerpt=title[:117]
            title=excerpt+'…'
            extras['titleDisplay']={'method':'source-excerpt','fullTitle':full_title,'maxLength':120}
            if not patch.get('semanticDescription'):
                description=source_text(source)
                patch['semanticDescription']=description if latin_text(description) else source_text(full_title)
                provenance['semanticDescription']=candidate['provenance']['title']
        patch['title']=title;provenance['title']=candidate['provenance']['title'];untranslated.discard('title')
        if removed:extras['titleCleanup']={'originalTitle':source,'removedNames':removed,'method':'verified-cast-names'}
        title_source=candidate.get('projectData',{})
        extras['englishTitleSource']=title_source.get('englishTitleSource','provider-english')
        extras['titleTranslationStatus']=title_source.get('titleTranslationStatus','declared-non-machine' if title_source.get('englishTitleVerified') is True else 'not-declared')
        break
    if 'title' not in patch:
        untranslated.add('title');notes.append('English title unavailable')
        notes.append('A verified English provider title is unavailable. Media Panel retains the original source video title.')
    if profile_lookups:extras['performerLookups']=profile_lookups[:100]
    for field in ['director','series','label']:
        if extras.get(field):
            if latin_text(extras[field]):untranslated.discard(field)
            else:untranslated.add(field)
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
    presentation={'language':'en','formatVersion':5,'originalLanguage':language,'original':original,
                  'untranslatedFields':sorted(untranslated),'translatedFields':sorted(translated),'notes':notes}
    indexed_entities=sorted(entities.values(),key=lambda entity:entity['kind']!='performer')
    if len(indexed_entities)>1024:notes.append('Some non-cast provider entities exceeded the index limit. All source records remain available.')
    return {'provider':'multi-source','referenceCode':code.upper(),'patch':patch,'provenance':provenance,
            'projectData':{**extras,**({'sourceTitle':bounded_text(source_title,255)} if isinstance(source_title,str) and source_title.strip() else {}),'fieldProvenance':extra_proof,'original':original,'originals':originals,'providerData':provider_data,'presentation':presentation,'entities':indexed_entities[:1024],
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
    if isinstance(error, (RemoteError, urllib.error.HTTPError)):
        status = error.status if isinstance(error, RemoteError) else error.code
        detail = 'HTTP ' + str(status) if isinstance(status, int) else 'HTTP request failed'
    if isinstance(error, RemoteError) and error.flow and str(error) in _FLOW_DIAGNOSTICS:
        detail += '. ' + _FLOW_DIAGNOSTICS[str(error)]
    if isinstance(error, RemoteError) and error.flow and error.html_denial:
        detail += '. Flow returned an HTML access denial. Check hosting access controls for worker API requests.'
    print('Flow worker failed during ' + (phase or _phase.get()) + ': ' + detail, file=sys.stderr, flush=True)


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
        with urllib.request.build_opener(NoRedirect).open(request, timeout=timeout if timeout is not None else 60 if url.endswith('/parts') else 20) as response:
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


def browse_listing(task, *, cancel_check=None, deadline=None):
    """Read one source page without creating a download or contacting a destination."""
    from uav_downloader.apps.watch_categories import SITES, find_target, iter_targets
    provider = task['provider']
    if provider not in SITES:
        raise ValueError('Unknown source provider')
    browser = SITES[provider]['browser']
    category = task.get('category', 'latest')
    if category == 'latest':
        preferred = 'feed:latest' if provider in {'JableTV', 'MissAV', 'SupJav'} else 'sort:latest-upload' if provider == 'Hanime1' else None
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
    rows = browser.fetch_page(url, cancel_check=cancelled, deadline=deadline) if provider == 'Huangguo' else browser.fetch_page(url)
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
            return json_request(self.origin + '/api/worker' + path, self.token, data, expected_origin=self.origin, timeout=timeout)
        except RemoteError as error:
            error.operation=error.operation or operation
            raise

    def binding(self, job):
        return {'claimToken': job['claimToken'], 'generation': job['generation']}

    def checkpoint(self, job, stage, **values):
        if STAGES.index(stage) < STAGES.index(job['stage']):
            return
        self.api('/jobs/' + job['id'] + '/checkpoint', {**self.binding(job), 'eventId': str(uuid.uuid4()), 'stage': stage, **values})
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
        parsed = checked_url(job['source_url'], self.allow_loopback)
        if self.allow_loopback and parsed.hostname in {'localhost', '127.0.0.1', '::1'}:
            # Isolated sample mode uses a generated local video; production
            # downloads always invoke the installed UAV adapter below.
            path = folder / 'sample.mp4'
            with urllib.request.urlopen(job['source_url'], timeout=20) as source, path.open('wb') as output:
                while chunk := source.read(1024 * 1024):
                    self.check_stop(cancel)
                    output.write(chunk)
        else:
            from uav_downloader.web.queue import run_download, validate_job
            settings = validate_job({'url': job['source_url'], 'resolution': job['quality'], 'max_workers': 4})
            last_report = [0.0]
            def progress(done, total, _speed, unit):
                self.check_stop(cancel)
                if unit == 'bytes' and time.monotonic() - last_report[0] > 5:
                    self.checkpoint(job, 'downloading', bytes=int(done), **({'totalBytes': int(total)} if total else {}))
                    last_report[0] = time.monotonic()
            if not run_download(settings, folder, cancel, progress):
                raise RemoteError(502, 'download_incomplete', 'The source download did not finish.')
            candidates = [p for p in folder.rglob('*') if p.is_file() and p.suffix.lower() in {'.mp4', '.mkv', '.webm', '.mov', '.m4v', '.avi'} and 'temp' not in p.parts]
            if len(candidates) != 1:
                raise RemoteError(409, 'ambiguous_output', 'The adapter did not produce exactly one final video.')
            path = candidates[0]
        (folder / 'download-complete.json').write_text('{}', encoding='utf-8')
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
                path = self.download(job, folder, cancel)
                file_size = path.stat().st_size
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
                        self.checkpoint(job,'uploading',uploadedBytes=offset+length)
                        last_upload_report=confirmed_at
                receipt = self.panel(job, 'uploads/' + upload_id + '/completion', {'source': parts})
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
            blocked=error.status==428 or error.code=='panel_approval_required'
            outcome='blocked' if blocked else 'retry' if error.status>=500 or error.status==429 else 'failed'
            code='panel_approval_required' if blocked else error.code
            self.release(job,outcome,code)
            safe_code=code if code in {'panel_approval_required','metadata_conflict','processing_failed','source_changed','ambiguous_output','receipt_mismatch','registration_receipt_mismatch','storage_upload_failed','download_incomplete'} else 'request_failed'
            asset=job['asset_id'] if re.fullmatch(r'[0-9a-fA-F-]{36}',str(job.get('asset_id') or '')) else 'unknown'
            stage=job.get('stage') if job.get('stage') in STAGES else 'unknown'
            operation=error.operation if error.operation in {'claim_transfer','sync_metadata','checkpoint','destination','heartbeat','release','panel_upload_status','panel_create_upload','panel_upload_part_grant','panel_complete_upload','panel_registration'} else 'transfer'
            print('Flow transfer '+outcome+' asset='+asset+' stage='+stage+' operation='+operation+' code='+safe_code+' HTTP '+str(error.status),file=sys.stderr,flush=True)
            if blocked:print('Approve Flow on the destination Media Panel before retrying this transfer.',file=sys.stderr,flush=True)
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

    def run(self, once=False):
        outcomes={key:0 for key in ['completed','processing','blocked','failed','retry']}
        if self.purpose == 'browse':
            warm_until = time.monotonic() + self.browse_idle_seconds
            if valid_epoch(self.browse_idle_until):
                warm_until = epoch_deadline(self.browse_idle_until, self.browse_idle_seconds)
            while not self.stop.is_set() and time.monotonic() < self.deadline - 45:
                try:
                    state = self.api('/browse/claim', {})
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
                self.stop.wait(min(3, remaining))
            return outcomes
        while not self.stop.is_set() and time.monotonic() < self.deadline - 45:
            try:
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
                if valid_epoch(result.get('nextWakeAt')) and 0 < result['nextWakeAt'] - time.time() <= 90:
                    remaining = min(epoch_deadline(result['nextWakeAt'], 90), self.deadline - 45) - time.monotonic()
                    if remaining > 0:
                        self.stop.wait(min(30, remaining))
                        continue
                return outcomes
            outcome=self.process(result['job'])
            if outcome in outcomes:outcomes[outcome]+=1
            if once:
                return outcomes
        return outcomes

    def lookup_metadata(self, task):
        candidates, errors = [], []
        for provider, lookup in [('r18dev', r18dev_metadata), ('libredmm', libredmm_metadata),
                                 ('javtrailers',lambda code:javtrailers_metadata(code,next((item for item in candidates if item['provider']=='libredmm'),None))),
                                 ('javlibrary', javlibrary_metadata), ('javdb', javdb_metadata), ('javbus', javbus_metadata)]:
            if provider=='javbus' and candidates:
                break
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
        if candidates:
            try:
                candidates=[english_metadata(task['referenceCode'],candidates,task.get('sourceTitle'))]
            except Exception as error:
                report_failure(error,phase='validating English metadata')
                candidates=[];errors.append({'provider':'multi-source','error':'Provider fields failed identity or language validation.'})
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

    def browse(self, task):
        try:
            _phase.set('fetching a source listing')
            result = browse_listing(task, cancel_check=self.stop.is_set, deadline=self.deadline - 30)
        except Exception as error:
            report_failure(error, phase='fetching a source listing')
            result = {'items': [], 'hasNext': False, 'nextOffset': None, 'error': type(error).__name__}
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
            from uav_downloader.apps.watch_categories import SITES, find_target, iter_targets
            provider = scan['provider']
            browser = SITES[provider]['browser']
            if scan['category'] == 'latest':
                preferred = 'feed:latest' if provider in {'JableTV', 'MissAV', 'SupJav'} else 'sort:latest-upload' if provider == 'Hanime1' else None
                target = find_target(provider, preferred) if preferred else None
                target = target or next(iter(iter_targets(provider)))
            else:
                target = find_target(provider, scan['category'])
            if not target:
                raise ValueError('Unknown watcher category')
            fingerprints = set()
            for page in range(1, 11):
                if self.stop.is_set() or time.monotonic() > self.deadline - 60:
                    raise StopWork()
                base = target['url']
                url = (base + ('&' if '?' in base else '?') + 'sort_by=post_date&from=' + str(page)) if provider == 'JableTV' else browser.page_url(base, page) if page > 1 else base
                rows = browser.fetch_page(url)
                fingerprint = tuple(sorted(row.get('url', '') for row in rows))
                if not rows or fingerprint in fingerprints:
                    break
                fingerprints.add(fingerprint)
                items, historical = [], 0
                last_report = time.monotonic()
                for row in rows[:100]:
                    if self.stop.is_set() or time.monotonic() > self.deadline - 60:
                        raise StopWork()
                    if len(items) >= 10 or time.monotonic() - last_report >= 30:
                        self.api('/scans/' + scan['id'] + '/result', {'claimToken': scan['claimToken'], 'items': items, 'complete': False})
                        items = []
                        last_report = time.monotonic()
                    try:
                        published = published_date(row, browser)
                    except Exception:
                        published = None
                    if published is not None and published < scan['baseline']:
                        historical += 1
                    items.append({'url': row['url'], 'title': (row.get('title') or row['url'])[:200],
                                  'referenceCode': infer_reference_code(row['url'], row.get('title') or ''), 'publishedAt': published})
                self.api('/scans/' + scan['id'] + '/result', {'claimToken': scan['claimToken'], 'items': items, 'complete': False})
                if historical == len(rows) or getattr(rows, 'has_next', True) is False:
                    break
            self.api('/scans/' + scan['id'] + '/result', {'claimToken': scan['claimToken'], 'items': [], 'complete': True})
        except Exception as error:
            if isinstance(error, RemoteError) and error.status == 409:
                return
            try:
                self.api('/scans/' + scan['id'] + '/result', {'claimToken': scan['claimToken'], 'items': [], 'complete': True, 'error': type(error).__name__})
            except RemoteError as stopped:
                if stopped.status != 409:
                    raise

def runtime_token(origin, account_id):
    if os.environ.get('FLOW_WORKER_TOKEN'):
        return os.environ['FLOW_WORKER_TOKEN']
    audience = urllib.parse.quote(origin, safe='')
    _phase.set('requesting the GitHub runner identity')
    oidc = json_request(os.environ['ACTIONS_ID_TOKEN_REQUEST_URL'] + '&audience=' + audience,
                        os.environ['ACTIONS_ID_TOKEN_REQUEST_TOKEN'])['value']
    _phase.set('exchanging the GitHub identity with Flow')
    result = json_request(origin + '/api/worker/exchange', data={'accountId': account_id, 'assertion': oidc}, expected_origin=origin)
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
        state = worker.api('/work-state')
        if state.get('purpose') in {'browse', 'transfer'}:
            worker.purpose = state['purpose']
        if type(state.get('idleSeconds')) is int and state['idleSeconds'] > 0:
            worker.browse_idle_seconds = min(3600, state['idleSeconds'])
        if valid_epoch(state.get('idleUntil')):
            worker.browse_idle_until = state['idleUntil']
        if probe:
            ready = state['hasWork']
            if os.environ.get('GITHUB_OUTPUT'):
                with open(os.environ['GITHUB_OUTPUT'], 'a', encoding='utf-8') as output:
                    output.write('has_work=' + str(ready).lower() + '\n')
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

def entrypoint():
    try:
        return main() or 0
    except Exception as error:
        report_failure(error)
        return 1


if __name__ == '__main__':
    raise SystemExit(entrypoint())
