import hashlib
import importlib.util
from pathlib import Path
import sys
import types
import unittest
from unittest.mock import MagicMock,patch


class ServerPreflight(unittest.TestCase):
    def test_preflight_checks_the_configured_browser_without_navigating(self):
        path=Path(__file__).with_name('server-worker.py')
        spec=importlib.util.spec_from_file_location('server_preflight',path)
        launcher=importlib.util.module_from_spec(spec);spec.loader.exec_module(launcher)
        checksum=hashlib.sha256(path.with_name('flow-worker.py').read_text(encoding='utf8').encode()).hexdigest()
        manager=MagicMock();api=manager.__enter__.return_value
        fake=types.ModuleType('playwright.sync_api');fake.sync_playwright=lambda:manager
        modules={name:types.ModuleType(name) for name in ('uav_downloader','bs4','curl_cffi')}
        modules['playwright.sync_api']=fake
        with patch.dict(sys.modules,modules),patch.object(sys,'argv',[str(path),checksum,'--check']),patch.object(launcher.shutil,'which',return_value='fixture'),patch.dict(launcher.os.environ,{'FLOW_BROWSER_VIRTUAL_DISPLAY':'0'}):
            self.assertEqual(launcher.main(),0)
        api.chromium.launch.assert_called_once()
        self.assertTrue(api.chromium.launch.call_args.kwargs['headless'])
        api.chromium.launch.return_value.close.assert_called_once()
        api.chromium.launch.return_value.new_page.assert_not_called()


if __name__=='__main__':unittest.main()
