"""Internal launcher for a Flow-managed process. No public listener."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile


def main():
    path = Path(__file__).with_name('flow-worker.py')
    if hashlib.sha256(path.read_text(encoding='utf8').encode()).hexdigest() != sys.argv[1]:
        raise SystemExit('Worker is out of date')
    if '--check' in sys.argv:
        import uav_downloader, bs4, curl_cffi
        from playwright.sync_api import sync_playwright
        if sys.version_info < (3, 12) or not all(shutil.which(tool) for tool in ('ffmpeg', 'ffprobe')):
            raise SystemExit('Runtime incomplete')
        with sync_playwright() as api:
            spec = importlib.util.spec_from_file_location('flow_worker_check', path)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            browser = api.chromium.launch(**module._source_browser_launch_options(10000))
            browser.close()
        return 0

    config = json.load(sys.stdin)
    spec = importlib.util.spec_from_file_location('flow_worker', path)
    worker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(worker)
    with tempfile.TemporaryDirectory(prefix='nileframe-') as directory:
        os.chdir(directory)
        os.environ.update(FLOW_URL=config['origin'], FLOW_WORKER_TOKEN=config['token'],
                          GITHUB_RUN_ID=config['run'], FLOW_WORKER_PURPOSE=config['purpose'],
                          FLOW_CUSTOM_PLAYWRIGHT_ENABLED='1', FLOW_MAX_SECONDS='21000',
                          FLOW_DOWNLOAD_DIR=directory, FLOW_SAMPLE_MODE='1' if config['sample'] else '0')
        return worker.entrypoint()


if __name__ == '__main__':
    raise SystemExit(main())
