"""Local setup repairs and direct-file bootstrap, without installing packages."""
import base64
from pathlib import Path
import subprocess
import tempfile
import sys
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import patch


SOURCE = Path(__file__).with_name('local-hosted.py')


def bootstrap():
    module = ModuleType('local_hosted_test')
    module.__file__ = str(SOURCE)
    code = SOURCE.read_text().replace('__FLOW_WORKER__', base64.b64encode(b'# worker fixture').decode())
    exec(compile(code, str(SOURCE), 'exec'), module.__dict__)
    return module


class LocalSetup(unittest.TestCase):
    def test_private_address_preference_preserves_ipv6_and_is_opt_in(self):
        module=bootstrap()
        answers=[(23,1,6,'',('::1',443,0,0)),(2,1,6,'',('127.0.0.1',443))]
        original=lambda *args,**kwargs:list(answers)
        for enabled in ('0','1'):
            fake=SimpleNamespace(AF_INET=2,getaddrinfo=original)
            with patch.dict(module.os.environ,{'FLOW_IPV4_FIRST':enabled}),patch.dict(sys.modules,{'socket':fake}):
                exec(module.NETWORK_PREFERENCE,{})
            resolved=fake.getaddrinfo('fixture',443)
            self.assertCountEqual(resolved,answers)
            self.assertEqual(resolved[0][0],2 if enabled=='1' else 23)
    def test_repairs_missing_stale_and_damaged_environments_then_reuses_healthy_one(self):
        module = bootstrap()
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            def create(root, **_):
                binary = root / ('Scripts/python.exe' if module.os.name == 'nt' else 'bin/python')
                binary.parent.mkdir(parents=True, exist_ok=True)
                binary.touch()
            with patch.object(module, 'prepare_windows_platform'), patch.object(module.venv, 'create', side_effect=create) as created, patch.object(module.subprocess, 'run', return_value=SimpleNamespace(returncode=0)) as run:
                binary = module.prepare_runtime(home)
                self.assertTrue(binary.is_file())
                self.assertEqual(created.call_count, 1)
                module.prepare_runtime(home)
                self.assertEqual(created.call_count, 1)
                marker = home / 'runtime-v1/installed'
                marker.write_text('old dependencies')
                module.prepare_runtime(home)
                self.assertEqual(created.call_count, 1,'Dependency updates must not overwrite an existing Python executable.')
                run.side_effect = [SimpleNamespace(returncode=1), SimpleNamespace(returncode=0), SimpleNamespace(returncode=0), SimpleNamespace(returncode=0)]
                module.prepare_runtime(home)
                self.assertEqual(created.call_count, 1,'An import repair must reuse the existing interpreter.')
                self.assertEqual(marker.read_text(), module.RUNTIME_VERSION)

    def test_failed_install_does_not_mark_environment_ready(self):
        module = bootstrap()
        with tempfile.TemporaryDirectory() as folder, patch.object(module, 'prepare_windows_platform'), patch.object(module.venv, 'create'), patch.object(module.subprocess, 'run', side_effect=subprocess.CalledProcessError(1, ['pip'])):
            with self.assertRaises(subprocess.CalledProcessError):
                module.prepare_runtime(Path(folder))
            self.assertFalse((Path(folder) / 'runtime-v1/installed').exists())

    @unittest.skipUnless(__import__('os').name == 'nt', 'Windows runtime fallback')
    def test_stalled_wmi_uses_native_fallback_only_in_private_runtime(self):
        module=bootstrap()
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder)
            with patch.object(module.subprocess,'run',side_effect=[subprocess.TimeoutExpired(['probe'],8),SimpleNamespace(returncode=0)]) as run:
                module.prepare_windows_platform(root,root/'Scripts/python.exe')
            self.assertEqual(run.call_count,2)
            self.assertIn('import flow_windows_platform',(root/'Lib/site-packages/flow_windows_platform.pth').read_text())
            fallback=(root/'Lib/site-packages/flow_windows_platform.py').read_text()
            self.assertIn('raise OSError',fallback)
            self.assertNotIn('_uname_cache',fallback)

    def test_downloaded_file_does_not_depend_on_loader_global_s_and_keeps_key_off_child_arguments(self):
        module = bootstrap()
        with tempfile.TemporaryDirectory() as folder, patch.dict(module.os.environ, {'FLOW_LOCAL_HOME': folder}), patch.object(module.tempfile, 'tempdir', None), patch.object(module, 'prepare_runtime', return_value=Path('python')), patch.object(module.subprocess, 'Popen') as launch:
            child = launch.return_value
            child.returncode = 0
            def communicate(key):
                self.assertEqual(key, b'private-pairing-key')
                script = Path(launch.call_args.args[0][2])
                self.assertEqual(script.read_bytes(), SOURCE.read_bytes())
                self.assertEqual(script.with_name('flow-worker.py').read_bytes(), b'# worker fixture')
            child.communicate.side_effect = communicate
            with self.assertRaises(SystemExit) as result:
                module.install('https://flow.example.test', 'private-pairing-key')
            self.assertEqual(result.exception.code, 0)
            self.assertNotIn('private-pairing-key', launch.call_args.args[0])


if __name__ == '__main__':
    unittest.main()
