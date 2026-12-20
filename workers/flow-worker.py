"""Finite Nileframe Flow runner. Media bytes go directly to panel storage.

The control API owns durable state; this directory is only a local cache.
No source-site credentials, signed URLs or access tokens are logged.
"""
from __future__ import annotations
import base64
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

STAGES = ['queued', 'downloading', 'downloaded', 'uploading', 'uploaded', 'registering', 'registered', 'processing', 'completed']

def parse_date(value):
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).strip().replace('/', '-').replace('Z', '+00:00'))
        return int(parsed.replace(tzinfo=parsed.tzinfo or timezone.utc).timestamp())
    except ValueError:
        return None

def public_html(url):
    checked_url(url)
    request = urllib.request.Request(url, headers={'User-Agent': 'NileframeFlow/0.1 (metadata and publication-date reader)', 'Accept': 'text/html'})
    with urllib.request.urlopen(request, timeout=15) as response:
        data = response.read(2_000_001)
        if len(data) > 2_000_000:
            raise ValueError('Provider response too large')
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
    source_url = source_url or 'https://www.javbus.com/' + urllib.parse.quote(code)
    if html is None:
        soup = public_html(source_url)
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
    performers = list(dict.fromkeys(e.get_text(' ', strip=True) for e in soup.select('.star-name a, a.avatar-box span') if e.get_text(' ', strip=True)))[:24]
    tags = list(dict.fromkeys(e.get_text(' ', strip=True) for e in info.select('.genre a') if e.get_text(' ', strip=True)))[:24]
    studio = next((fields[k] for k in ['製作商', '制作商', 'studio'] if fields.get(k)), '')
    patch = {'referenceCode': returned, 'title': title.get_text(' ', strip=True)[:255]}
    if performers:
        patch['performers'] = performers
    if tags:
        patch['tags'] = tags
    if studio:
        patch['studio'] = studio[:255]
    provenance = {key: {'provider': 'javbus', 'referenceCode': returned, 'sourceUrl': source_url,
                         'fetchedAt': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')} for key in patch}
    return {'provider': 'javbus', 'referenceCode': returned, 'patch': patch, 'provenance': provenance,
            'projectData': {'releaseDate': next((fields[k] for k in ['發行日期', '发行日期', 'release date'] if fields.get(k)), ''), 'referenceCode': returned}}

class RemoteError(Exception):
    def __init__(self, status, code='request_failed', message='Remote request failed'):
        super().__init__(message)
        self.status, self.code = status, code

class StopWork(Exception):
    pass

def json_request(url, token=None, data=None, method=None, headers=None):
    request_headers = {'Accept': 'application/json', **(headers or {})}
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
        try:
            body = json.loads(error.read(16000))
        except (ValueError, OSError):
            body = {}
        raise RemoteError(error.code, body.get('code', 'request_failed'), body.get('error', 'Remote request failed')) from None

def checked_url(value, allow_loopback=False):
    parsed = urllib.parse.urlsplit(value)
    if parsed.username or parsed.password or parsed.fragment or parsed.scheme not in {'http', 'https'}:
        raise ValueError('Invalid transfer URL')
    if parsed.scheme != 'https' and not (allow_loopback and parsed.hostname in {'localhost', '127.0.0.1', '::1'}):
        raise ValueError('Transfers require HTTPS')
    return parsed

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
        return json_request(self.origin + '/api/worker' + path, self.token, data)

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
            elif receipt.get('processorStatus') == 'failed':
                raise RemoteError(409, 'processing_failed', 'Media Panel processing failed. The registered media is retained; retry processing in Media Panel.')
            else:
                self.checkpoint(job, 'processing', mediaId=media_id)
                self.api('/jobs/' + job['id'] + '/release', {**self.binding(job), 'outcome': 'processing', 'reason': 'Waiting for Media Panel processing.'})
        except StopWork:
            self.release(job, 'retry', 'Worker paused or its time budget ended.')
        except RemoteError as error:
            # Persistent authorization, metadata conflicts, or changed file
            # identity require a person; network/server failures can retry.
            self.release(job, 'retry' if error.status >= 500 or error.status == 429 else 'failed', error.code)
        except Exception as error:
            self.release(job, 'retry', type(error).__name__)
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
        while not self.stop.is_set() and time.monotonic() < self.deadline - 45:
            metadata = self.api('/metadata/claim', {})
            if metadata.get('task'):
                task = metadata['task']
                candidates, errors = [], []
                try:
                    candidates.append(javbus_metadata(task['referenceCode']))
                except Exception as error:
                    errors.append({'provider': 'javbus', 'error': type(error).__name__})
                self.api('/metadata/' + task['id'] + '/result', {'claimToken': task['claimToken'], 'candidates': candidates, 'errors': errors})
            scan = self.api('/scans/claim', {}).get('scan')
            if scan:
                self.scan(scan)
            result = self.api('/claim', {'workerId': self.worker_id})
            if not result.get('job'):
                if metadata.get('task') or scan:
                    if once:
                        return
                    continue
                return
            self.process(result['job'])
            if once:
                return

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
                    found = re.search(r'(?i)\b([a-z]{2,12}-\d{2,8})\b', row.get('title', ''))
                    items.append({'url': row['url'], 'title': (row.get('title') or row['url'])[:200],
                                  'referenceCode': found.group(1).upper() if found else '', 'publishedAt': published})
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
    oidc = json_request(os.environ['ACTIONS_ID_TOKEN_REQUEST_URL'] + '&audience=' + audience,
                        os.environ['ACTIONS_ID_TOKEN_REQUEST_TOKEN'])['value']
    result = json_request(origin + '/api/worker/exchange', data={'accountId': account_id, 'assertion': oidc})
    if result.get('scheduled'):
        raise SystemExit(0)
    return result['token']

def main():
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
    worker.run(once='--once' in sys.argv)

if __name__ == '__main__':
    main()
