"""Foreground Local hosted session. Served with the exact Flow release embedded."""
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import venv

payload = base64.b64decode('__FLOW_WORKER__')
version = hashlib.sha256(payload).hexdigest()
DEPENDENCIES = (
    'https://codeload.github.com/Alos21750/UAV-Downloader/zip/8d3fdda8da310d0dc597991a0bb6b93961d2f7c7',
    'curl-cffi==0.15.0', 'playwright==1.66.1', 'imageio-ffmpeg==0.6.0',
)
RUNTIME_VERSION = hashlib.sha256('\n'.join(DEPENDENCIES).encode()).hexdigest()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def request(origin, path, data, token=None):
    headers = {'Content-Type': 'application/json', 'User-Agent': 'NileframeFlow/0.1'}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    req = urllib.request.Request(origin + '/api/worker/local/' + path,
                                 json.dumps(data).encode(), headers)
    with urllib.request.build_opener(NoRedirect).open(req, timeout=20) as reply:
        return json.load(reply)


def serve(origin, key):
    import importlib.util
    if not shutil.which('curl.exe' if os.name == 'nt' else 'curl'):
        raise SystemExit('curl unavailable. Install curl and generate a fresh command.')
    from uav_downloader.sites.base import locate_ffmpeg
    if not locate_ffmpeg():
        raise SystemExit('FFmpeg unavailable. Check the runtime directory and disk space.')
    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        chrome = p.chromium.launch(channel='chrome', headless=True)
        chrome.close()
    spec = importlib.util.spec_from_file_location('flow_worker', Path(__file__).with_name('flow-worker.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    os.environ['FLOW_CUSTOM_PLAYWRIGHT_ENABLED'] = '1'
    session = request(origin, 'register', {'key': key, 'version': version})
    stop = threading.Event()
    deadline = time.monotonic() + 21000

    def process(info):
        with tempfile.TemporaryDirectory(prefix='flow-cache-') as cache:
            worker = module.Worker(origin, info['token'], cache, max_seconds=21000)
            worker.worker_id = info['run']
            worker.purpose = info['purpose']
            worker.stop = stop
            try:
                while not stop.is_set() and time.monotonic() < deadline - 60:
                    try:
                        state = worker.initial_state()
                        if state.get('hasWork'):
                            worker.run(once=worker.purpose == 'transfer')
                        else:
                            module.close_source_browser(idle_only=True)
                            stop.wait(5 if worker.purpose == 'browse' else 12)
                    except module.RemoteError as error:
                        if error.status in (401, 403):
                            stop.set()
                        else:
                            stop.wait(10)
                    except Exception as error:
                        module.report_failure(error, phase='local session')
                        stop.wait(10)
            finally:
                module.close_source_browser()
                stop.set()

    threads = [threading.Thread(target=process, args=(info,)) for info in session['workers']]
    print('Local hosted connected. Keep this window open. Ctrl+C disconnects.', flush=True)
    for thread in threads:
        thread.start()
    try:
        last = time.monotonic()
        while not stop.wait(20) and time.monotonic() < deadline:
            try:
                request(origin, 'presence', {'stop': False}, session['token'])
                last = time.monotonic()
            except urllib.error.HTTPError as error:
                if error.code in (401, 403) or time.monotonic() - last > 60:
                    break
            except OSError:
                if time.monotonic() - last > 60:
                    break
    except KeyboardInterrupt:
        pass
    finally:
        stop.set()
        for thread in threads:
            thread.join()
        for info in session['workers']:
            try:
                module.json_request(origin + '/api/worker/retire', info['token'], {}, expected_origin=origin, timeout=8)
            except Exception:
                pass
        try:
            request(origin, 'presence', {'stop': True}, session['token'])
        except Exception:
            pass
        print('Local hosted disconnected.')


def prepare_runtime(home):
    root = home / 'runtime-v1'
    python = root / ('Scripts/python.exe' if os.name == 'nt' else 'bin/python')
    marker = root / 'installed'
    probe = [str(python), '-I', '-c', 'import uav_downloader, bs4, curl_cffi, playwright.sync_api, imageio_ffmpeg']
    try:
        ready = (python.is_file() and marker.is_file() and marker.read_text() == RUNTIME_VERSION)
    except (OSError, UnicodeError):
        ready = False
    if ready:
        ready = subprocess.run(probe, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
    if not ready:
        print('Preparing isolated Flow dependencies in', root, flush=True)
        venv.create(root, with_pip=True)
        subprocess.run([str(python), '-m', 'pip', 'install', '--disable-pip-version-check',
                        *DEPENDENCIES], check=True)
        subprocess.run(probe, check=True)
        marker.write_text(RUNTIME_VERSION)
    return python


def install(origin, key):
    if sys.version_info[:2] != (3, 12):
        raise SystemExit('Use Python 3.12 for the Flow worker.')
    home = Path(os.environ.get('FLOW_LOCAL_HOME') or Path.home() / '.nileframe-flow').resolve()
    temporary = home / 'temp'
    temporary.mkdir(parents=True, exist_ok=True)
    os.environ.update(TEMP=str(temporary), TMP=str(temporary), PIP_CACHE_DIR=str(home / 'pip'))
    tempfile.tempdir = str(temporary)
    python = prepare_runtime(home)
    print('Checking FFmpeg, Chrome and Flow access...', flush=True)
    with tempfile.TemporaryDirectory(prefix='flow-session-') as folder:
        path = Path(folder) / 'local-hosted.py'
        # The one-line loader supplies s; a downloaded bootstrap file does not.
        path.write_bytes(s if 's' in globals() else Path(__file__).read_bytes())
        path.with_name('flow-worker.py').write_bytes(payload)
        child = subprocess.Popen([str(python), '-I', str(path), '--serve', origin], stdin=subprocess.PIPE, cwd=folder)
        try:
            child.communicate(key.encode())
        except KeyboardInterrupt:
            child.wait()
        raise SystemExit(child.returncode)


if __name__ == '__main__':
    try:
        if sys.argv[1] == '--serve':
            serve(sys.argv[2], sys.stdin.read().strip())
        else:
            install(sys.argv[1], sys.argv[2])
    except urllib.error.HTTPError as error:
        raise SystemExit('Flow returned HTTP %s. Check Local hosted and generate a fresh command.' % error.code)
