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

def public_html(url, *, allowed_hosts=None, language=None, as_json=False):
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
                return super().redirect_request(req, fp, code, msg, headers, newurl)
        response = urllib.request.build_opener(TrustedRedirect()).open(request, timeout=15)
    else:
        response = urllib.request.urlopen(request, timeout=15)
    with response:
        validate(response.geturl())
        data = response.read(2_000_001)
        if len(data) > 2_000_000:
            raise ValueError('Provider response too large')
        if as_json:
            return json.loads(data)
        from bs4 import BeautifulSoup
        return BeautifulSoup(data, 'html.parser')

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
    performers = list(dict.fromkeys(bounded_text(e.get_text(' ', strip=True), 80) for e in soup.select('.star-name a, a.avatar-box span') if e.get_text(' ', strip=True)))[:24]
    tags = list(dict.fromkeys(bounded_text(e.get_text(' ', strip=True), 80) for e in info.select('.genre a') if e.get_text(' ', strip=True)))[:24]
    studio = next((fields[k] for k in ['製作商', '制作商', 'studio'] if fields.get(k)), '')
    patch = {'referenceCode': returned, 'title': bounded_text(title.get_text(' ', strip=True), 255)}
    if performers:
        patch['performers'] = performers
    if tags:
        patch['tags'] = tags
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
    patch = {'referenceCode': returned, 'title': bounded_text(heading.get_text(' ', strip=True), 255)}
    studio = field('片商', 'studio', 'maker')
    if studio:
        patch['studio'] = bounded_text(studio.get_text(' ', strip=True), 255)
    for name, labels in [('performers', ('演員', '演员', 'actors', 'actor(s)')), ('tags', ('類別', '类别', 'tags'))]:
        value = field(*labels)
        if value:
            names = list(dict.fromkeys(bounded_text(a.get_text(' ', strip=True), 80) for a in value.select('a') if a.get_text(' ', strip=True)))[:24]
            if names:
                patch[name] = names
    project = {'referenceCode': returned}
    original={'title':heading.get_text(' ',strip=True),'studio':patch.get('studio',''),
              'performers':patch.get('performers',[]),'tags':patch.get('tags',[]),'categories':[]}
    entities=[]
    for kind,labels in [('performer',('演員','演员','actors','actor(s)')),('studio',('片商','studio','maker')),
                        ('series',('系列','series')),('tag',('類別','类别','tags')),('director',('導演','导演','director'))]:
        value=field(*labels)
        if value:
            for anchor in value.select('a[href]')[:24]:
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
                         ('director', ('導演', '导演', 'director')), ('series', ('系列', 'series'))]:
        value = field(*labels)
        if value:
            project[name] = bounded_text(value.get_text(' ', strip=True), 255)
    provenance = {key: {'provider': 'javdb', 'referenceCode': returned, 'sourceUrl': source_url,
                         'fetchedAt': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')} for key in patch}
    return {'provider': 'javdb', 'referenceCode': returned, 'patch': patch, 'provenance': provenance, 'projectData': project}


def latin_text(value):
    text=str(value or '').strip()
    return bool(text) and any(c.isalpha() for c in text) and all(not c.isalpha() or 'LATIN' in unicodedata.name(c,'') for c in text)


def english_alias(value):
    text=str(value or '').strip()
    if latin_text(text):
        return text
    for alias in re.findall(r'[（(]([^()（）]{1,255})[）)]',text):
        if latin_text(alias):
            return alias.strip()
    return ''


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
              'tags':[str(v.get('name_ja') or '') for v in (detail.get('categories') or []) if isinstance(v,dict)],'categories':[]}
    patch={'referenceCode':str(detail['dvd_id'])}
    official=bool(detail.get('title_en')) and detail.get('title_en_is_machine_translation') is False and latin_text(detail['title_en'])
    patch['title']=bounded_text(detail['title_en'] if official else code.upper(),255)
    if latin_text(detail.get('maker_name_en')):patch['studio']=bounded_text(detail['maker_name_en'],255)
    entities=[]
    for kind,records in [('performer',(detail.get('actresses') or [])+(detail.get('actors') or [])),
                         ('director',detail.get('directors') or []),('tag',detail.get('categories') or [])]:
        english=[]
        for entity in records[:64]:
            if not isinstance(entity,dict):continue
            name=str(entity.get('name_romaji') or entity.get('name_en') or '')
            source_name=str(entity.get('name_kanji') or entity.get('name_ja') or name)
            if kind=='performer':original['performers'].append(source_name)
            if latin_text(name):english.append(bounded_text(name,80))
            identity=entity.get('id')
            if identity is not None and source_name:
                entry={'kind':kind,'provider':'r18dev','sourceId':str(identity),'name':name if latin_text(name) else source_name,
                       'originalName':source_name,'aliases':[name] if latin_text(name) and name!=source_name else [],'sourceUrl':source}
                image=entity.get('image_url')
                if isinstance(image,str) and urllib.parse.urlsplit(image).hostname in {'pics.dmm.co.jp','pics.dmm.com','pics.r18.com'} and image.startswith('https://'):
                    entry['imageUrl']=image
                entities.append(entry)
        if english and kind in {'performer','tag'}:patch['performers' if kind=='performer' else 'tags']=list(dict.fromkeys(english))[:24]
    for kind,prefix in [('studio','maker'),('series','series'),('label','label')]:
        identity=detail.get(prefix+'_id');name=detail.get(prefix+'_name_en');source_name=detail.get(prefix+'_name_ja')
        if identity is not None and (name or source_name):
            entities.append({'kind':kind,'provider':'r18dev','sourceId':str(identity),'name':name if latin_text(name) else str(source_name or name),
                             'originalName':str(source_name or name),'aliases':[name] if latin_text(name) and name!=source_name else [],'sourceUrl':source})
    provenance={key:{'provider':'r18dev','referenceCode':str(detail['dvd_id']),'sourceUrl':source,
                     'fetchedAt':datetime.now(timezone.utc).isoformat().replace('+00:00','Z')} for key in patch}
    return {'provider':'r18dev','referenceCode':str(detail['dvd_id']),'patch':patch,'provenance':provenance,
            'projectData':{'referenceCode':str(detail['dvd_id']),'contentId':content,'releaseDate':detail.get('release_date'),
                           'durationMinutes':detail.get('runtime_mins'),'original':original,'entities':entities,'englishTitleVerified':official}}


def english_metadata(code,candidates):
    patch={};provenance={};entities={};original={};originals={};provider_data={};extras={};untranslated=set();translated=set();notes=[];partial_lists=set()
    for candidate in candidates:
        if str(candidate.get('referenceCode','')).upper()!=code.upper():
            raise ValueError('The provider returned a different reference code')
        data=candidate.get('projectData') or {};raw=candidate.get('patch') or {}
        provider_data[candidate['provider']]={k:v for k,v in data.items() if k not in {'entities','original'}}
        for key in ['releaseDate','durationMinutes','duration','director','series','contentId']:
            if data.get(key) is not None:extras.setdefault(key,data[key])
        source_original=data.get('original') or {k:raw.get(k,[] if k in {'performers','tags','categories'} else '') for k in ['title','studio','performers','tags','categories']}
        originals[candidate['provider']]=source_original
        for key,value in source_original.items():
            if value and not original.get(key):original[key]=value
        for entry in data.get('entities',[]):
            key=(entry['kind'],entry['provider'],entry['sourceId'])
            entities.setdefault(key,entry)
        for field,value in raw.items():
            is_list=field in {'performers','tags','categories','contentType'}
            if (field in patch and (not is_list or field not in partial_lists)) or field not in candidate.get('provenance',{}):continue
            complete=True
            if field=='referenceCode':new=code.upper()
            elif field=='title':
                if data.get('englishTitleVerified') is False:continue
                if not latin_text(value) or re.search(r'(?i)FANZA|limited edition|photo set|\u9650\u5b9a|\u751f\u5199\u771f|\u30a2\u30af\u30ea\u30eb|\u7279\u5178',str(value)):continue
                new=bounded_text(value,255)
            elif field in {'studio'}:new=bounded_text(english_alias(value),255) if english_alias(value) else ''
            elif is_list:
                if not isinstance(value,list):continue
                new=list(dict.fromkeys(bounded_text(english_alias(v),80) for v in value if english_alias(v)))[:24]
                source_items=source_original.get(field)
                expected_count=len(source_items) if isinstance(source_items,list) else len(value)
                complete=len(new)>=expected_count and len(new)>=len(value)
                if field in patch and not complete:continue
            else:continue
            if new:
                patch[field]=new;provenance[field]=candidate['provenance'][field]
                if is_list:
                    if complete:partial_lists.discard(field)
                    else:partial_lists.add(field)
                translated.discard(field)
                if source_original.get(field) and source_original[field]!=new:translated.add(field)
    for field,value in original.items():
        if value and field not in patch:untranslated.add(field)
    untranslated.update(partial_lists)
    if 'title' not in patch:
        patch['title']=code.upper();provenance['title']=provenance['referenceCode'];notes.append('English title unavailable')
    original_title=str(original.get('title') or '')
    if re.search(r'(?i)FANZA|limited edition|photo set|\u9650\u5b9a|\u751f\u5199\u771f|\u30a2\u30af\u30ea\u30eb|\u7279\u5178',original_title):
        notes.append('The provider title may describe a physical edition. Review the release identity.')
    text=' '.join(str(v) for v in original.values())
    language='mixed' if re.search(r'[\u3040-\u30ff\u3400-\u9fff]',text) and re.search(r'[A-Za-z]{3}',text) else 'ja' if re.search(r'[\u3040-\u30ff]',text) else 'zh' if re.search(r'[\u3400-\u9fff]',text) else 'en'
    presentation={'language':'en','formatVersion':2,'originalLanguage':language,'original':original,
                  'untranslatedFields':sorted(untranslated),'translatedFields':sorted(translated),'notes':notes}
    return {'provider':'multi-source','referenceCode':code.upper(),'patch':patch,'provenance':provenance,
            'projectData':{**extras,'original':original,'originals':originals,'providerData':provider_data,'presentation':presentation,'entities':list(entities.values())}}


class RemoteError(Exception):
    def __init__(self, status, code='request_failed', message='Remote request failed', *, flow=False, html_denial=False):
        super().__init__(message)
        self.status, self.code = status, code
        self.flow = flow
        self.html_denial = html_denial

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


def json_request(url, token=None, data=None, method=None, headers=None, *, expected_origin=None):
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
        with urllib.request.build_opener(NoRedirect).open(request, timeout=60 if url.endswith('/parts') else 20) as response:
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


class Worker:
    def __init__(self, origin, token, root, *, allow_loopback=False, max_seconds=2700):
        checked_url(origin, allow_loopback)
        self.origin, self.token = origin.rstrip('/'), token
        self.root = Path(root).resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.allow_loopback = allow_loopback
        self.deadline = time.monotonic() + max_seconds
        self.stop = threading.Event()
        self.worker_id = os.environ.get('GITHUB_RUN_ID', str(uuid.uuid4()))

    def api(self, path, data=None):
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
        else:
            _phase.set('updating work in Flow')
        return json_request(self.origin + '/api/worker' + path, self.token, data, expected_origin=self.origin)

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
        for attempt in range(2):
            target = self.destination(job)
            checked_url(target['url'], self.allow_loopback)
            try:
                return json_request(target['url'] + '/api/v1/integrations/' + path, target['token'], data, method,
                                    {'X-Nileframe-Installation': target['installationId'], 'X-Nileframe-Generation': str(job['generation'])})
            except RemoteError as error:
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
                self.checkpoint(job, 'uploading')
                parts = []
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
                receipt = self.panel(job, 'uploads/' + upload_id + '/completion', {'source': parts})
            elif spec:
                # A replacement runner advances the generation on the same
                # immutable binding before any further mutations.
                receipt = self.panel(job, 'uploads', {'assetId': job['asset_id'], 'workId': job['id'], 'generation': job['generation'], 'sha256': job['sha256'], 'upload': spec})
            self.checkpoint(job, 'uploaded', objectKey=receipt['objectKey'])
            if receipt['status'] != 'registered':
                self.check_stop(cancel)
                self.checkpoint(job, 'registering')
                receipt = self.panel(job, 'uploads/' + upload_id + '/registration', {})
            media_id = receipt.get('mediaId')
            if not media_id or receipt['uploadId'] != upload_id or receipt['assetId'] != job['asset_id']:
                raise RemoteError(409, 'registration_receipt_mismatch')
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
            print('Flow transfer '+outcome+' asset='+asset+' stage='+stage+' code='+safe_code+' HTTP '+str(error.status),file=sys.stderr,flush=True)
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
        while not self.stop.is_set() and time.monotonic() < self.deadline - 45:
            browse = self.api('/browse/claim', {}).get('task')
            if browse:
                self.browse(browse)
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
            if not result.get('job'):
                if metadata.get('task') or scan:
                    if once:
                        return outcomes
                    continue
                return outcomes
            outcome=self.process(result['job'])
            if outcome in outcomes:outcomes[outcome]+=1
            if once:
                return outcomes
        return outcomes

    def lookup_metadata(self, task):
        candidates, errors = [], []
        for provider, lookup in [('r18dev', r18dev_metadata), ('javdb', javdb_metadata), ('javbus', javbus_metadata)]:
            if provider=='javbus' and candidates:
                break
            try:
                _phase.set('looking up reference-code metadata')
                candidates.append(lookup(task['referenceCode']))
            except Exception as error:
                report_failure(error, phase='looking up reference-code metadata')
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
                candidates=[english_metadata(task['referenceCode'],candidates)]
            except Exception as error:
                report_failure(error,phase='validating English metadata')
                candidates=[];errors.append({'provider':'multi-source','error':'Provider fields failed identity or language validation.'})
        result = {'claimToken': task['claimToken'], 'candidates': candidates, 'errors': errors}
        try:
            self.api('/metadata/' + task['id'] + '/result', result)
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
                    self.api('/metadata/' + task['id'] + '/result', failure)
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
        except RemoteError as error:
            if error.status != 409:
                raise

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
    if '--probe' in sys.argv:
        ready = worker.api('/work-state')['hasWork']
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

def entrypoint():
    try:
        return main() or 0
    except Exception as error:
        report_failure(error)
        return 1


if __name__ == '__main__':
    raise SystemExit(entrypoint())
