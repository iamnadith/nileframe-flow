"""Real browser regression for ordinary source quality controls; no live sites."""
import importlib.util
import os
from pathlib import Path
import platform
import sys
import time

platform._uname_cache = platform.uname_result('Windows' if os.name == 'nt' else 'Linux', 'fixture', '', '', 'AMD64')
sys.path.insert(0, str(Path('.runtime/flow-browser-audit').resolve()))
from playwright.sync_api import sync_playwright

spec = importlib.util.spec_from_file_location('flow_runner', Path('workers/flow-worker.py'))
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


def fixture(provider, default_only=False, conflict=False):
    button, container = ('download', 'download_v') if provider == 'RexPorn' else ('dlink', 'loadlinks')
    choices = '' if default_only else ''.join(
        '<a data-c="fixture" href="#" onclick="event.preventDefault();fetch(\'https://d6.vstor.top/selected-' + q + '.mp4\')' +
        (';fetch(\'https://d6.vstor.top/competing.mp4\')' if conflict else '') + '">' + q + 'p</a>' for q in ['720', '1080', '2160'])
    return '<button id="' + button + '" onclick="document.getElementById(\'' + container + '\').style.display=\'block\';fetch(\'https://d6.vstor.top/bootstrap.mp4\')">Download</button>' + \
        '<div id="' + container + '" style="display:none">' + choices + '<a style="display:none" data-c="fixture">240p</a></div>' + \
        '<aside><a data-c="unrelated">4320p</a></aside>'


passed = 0
with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True, channel='chrome' if os.name == 'nt' else 'chromium')
    try:
        for provider in ['JoysPorn', 'RexPorn']:
            for quality in [None, '720', 'highest', 'lowest', '1440', 'default-only', 'conflict', 'cancel']:
                context = browser.new_context()
                captured = {'phase': 'inactive', 'bootstrap': ['https://d6.vstor.top/preloaded-preview.mp4'], 'selected': []}

                def intercept(route):
                    try:
                        runner.custom_source_url(provider,route.request.url,kind='media')
                    except ValueError:
                        pass
                    else:
                        urls = captured[captured['phase']]
                        if route.request.url not in urls:
                            urls.append(route.request.url)
                    route.abort()

                context.route('**/*', intercept)
                page = context.new_page()
                page.set_content(fixture(provider, quality == 'default-only', quality == 'conflict'))
                try:
                    value = runner._source_choice(page, provider, captured,
                        quality='provider-default' if quality == 'default-only' else '720' if quality in {'conflict', 'cancel'} else quality,
                        inspect_only=quality is None, cancel_check=(lambda: True) if quality == 'cancel' else None,
                        deadline=time.monotonic()+20)
                    if quality is None:
                        assert value == {'options': ['2160', '1080', '720']}, value
                    elif quality == 'default-only':
                        assert value['quality'] == 'provider-default' and value['url'].endswith('/bootstrap.mp4'), value
                    else:
                        expected = '2160' if quality == 'highest' else '720'
                        assert quality not in {'1440', 'conflict', 'cancel'}, 'Expected a safe failure'
                        assert value['quality'] == expected and value['url'].endswith('/selected-'+expected+'.mp4'), value
                    passed += 1
                except ValueError:
                    assert quality in {'1440', 'conflict'}, quality
                    passed += 1
                except runner.StopWork:
                    assert quality == 'cancel', quality
                    passed += 1
                finally:
                    context.close()
    finally:
        browser.close()
print(str(passed)+' source-choice browser cases passed; all dummy media requests aborted.')
