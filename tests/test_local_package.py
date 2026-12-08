"""Regression checks for incomplete or corrupt downloadable packages."""

from pathlib import Path
import importlib.util
import json
import shutil
import struct
import tempfile
import unittest
import zipfile


CHECKOUT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('basket_package', CHECKOUT / 'scripts/package-local.py')
packager = importlib.util.module_from_spec(spec)
spec.loader.exec_module(packager)


class PackageTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.original_root = packager.ROOT
        packager.ROOT = self.root
        for name in set(packager.RUNTIME_FILES + packager.SOURCE_FILES):
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('fixture\n', encoding='utf-8')
        (self.root / 'package.json').write_text(json.dumps({'name': 'fixture', 'type': 'module'}))
        (self.root / 'lib/app-version.mjs').write_text("export const APP_VERSION = 'test-version';\n")
        shutil.copyfile(CHECKOUT / 'scripts/fetch-windows-runtime.py', self.root / 'scripts/fetch-windows-runtime.py')
        self.web = self.root / 'local/web'
        (self.web / 'assets').mkdir(parents=True)
        (self.web / 'index.html').write_text('<script src="/assets/main.js"></script><link rel="stylesheet" href="/assets/main.css">')
        (self.web / 'assets/main.js').write_text('window.fixture = true;')
        (self.web / 'assets/main.css').write_text('body { background: #07152b; }')
        (self.web / 'favicon.svg').write_text('<svg xmlns="http://www.w3.org/2000/svg"/>')

    def tearDown(self):
        packager.ROOT = self.original_root
        self.temporary.cleanup()

    def test_refuses_missing_referenced_stylesheet(self):
        (self.web / 'assets/main.css').unlink()
        with self.assertRaisesRegex(ValueError, 'missing asset'):
            packager.validate_web(self.web)

    def test_refuses_uncompiled_tailwind_styles(self):
        (self.web / 'assets/main.css').write_text('@theme inline { --color-primary: blue; }')
        with self.assertRaisesRegex(ValueError, 'uncompiled Tailwind'):
            packager.validate_web(self.web)

    def test_refuses_asset_outside_built_interface(self):
        (self.web / 'index.html').write_text('<script src="/assets/../../private.js"></script><link rel="stylesheet" href="/assets/main.css">')
        with self.assertRaisesRegex(ValueError, 'Unsupported local asset path'):
            packager.validate_web(self.web)

    def test_requires_postcss_config_for_rebuildable_source(self):
        (self.root / 'postcss.config.mjs').unlink()
        with self.assertRaisesRegex(ValueError, 'postcss.config.mjs'):
            packager.package(self.root / 'output.zip')

    def test_refuses_package_without_standalone_stop_helper(self):
        (self.root / 'local/stop.mjs').unlink()
        with self.assertRaisesRegex(ValueError, 'local/stop.mjs'):
            packager.package(self.root / 'output.zip')

    def test_packaged_source_and_assets_match_manifest_and_exclude_private_state(self):
        (self.root / 'local/data').mkdir()
        (self.root / 'local/data/order-journal.json').write_text('{"private":"financial-record"}')
        (self.root / '.env').write_text('PRIVATE_TOKEN=fixture')
        (self.root / 'connection-diagnostics.txt').write_text('private-local-diagnostic')
        (self.root / 'tests').mkdir(exist_ok=True)
        (self.root / 'tests/local-server.test.mjs').write_text('// fixture test')
        output = packager.package(self.root / 'output.zip')
        with zipfile.ZipFile(output) as archive:
            self.assertIsNone(archive.testzip())
            names = archive.namelist()
            self.assertIn('Basket-Studio/source/postcss.config.mjs', names)
            self.assertIn('Basket-Studio/diagnose-windows.cmd', names)
            self.assertIn('Basket-Studio/local/diagnose-connection.mjs', names)
            self.assertFalse(any('/local/data/' in name or '.env' in name
                                 or name.endswith('connection-diagnostics.txt') for name in names))
            metadata = json.loads(archive.read('Basket-Studio/PACKAGE-INFO.json'))
            self.assertEqual(metadata['application_version'], 'test-version')
            instructions = archive.read('Basket-Studio/START-HERE.txt').decode('utf-8')
            self.assertIn('Version: ' + metadata['application_version'], instructions)
            self.assertIn('https://github.com/NerdyGeneral/Basket-Trader/releases/latest', instructions)
            for path, expected in metadata['web_assets'].items():
                self.assertEqual(packager.digest(archive.read('Basket-Studio/local/web/' + path)), expected)
            for path, expected in metadata['source_files'].items():
                self.assertEqual(packager.digest(archive.read('Basket-Studio/source/' + path)), expected)
            for path, expected in metadata['runtime_files'].items():
                self.assertEqual(packager.digest(archive.read('Basket-Studio/' + path)), expected)
            source = json.loads(archive.read('Basket-Studio/source/package.json'))
            self.assertIn('tests/local-server.test.mjs', source['scripts']['test'])

    def test_refuses_changed_runtime_before_creating_archive(self):
        release_spec = importlib.util.spec_from_file_location('node_release', CHECKOUT / 'scripts/fetch-windows-runtime.py')
        release = importlib.util.module_from_spec(release_spec)
        release_spec.loader.exec_module(release)
        runtime = self.root / 'runtime'
        runtime.mkdir()
        executable = bytearray(72)
        executable[:2] = b'MZ'
        struct.pack_into('<I', executable, 0x3c, 64)
        executable[64:68] = b'PE\0\0'
        struct.pack_into('<H', executable, 68, 0x8664)
        (runtime / 'node.exe').write_bytes(executable)
        (runtime / 'LICENSE').write_text('license')
        metadata = {
            'version': release.VERSION, 'architecture': 'x64', 'platform': 'win32',
            'archive_sha256': release.ARCHIVE_SHA256,
            'node_exe_sha256': packager.digest(executable),
            'license_sha256': packager.digest(b'license'),
        }
        (runtime / 'runtime.json').write_text(json.dumps(metadata))
        packager.validate_runtime(runtime)
        with (runtime / 'node.exe').open('ab') as file:
            file.write(b'corrupted')
        with self.assertRaisesRegex(ValueError, 'executable checksum'):
            packager.package(self.root / 'output.zip', runtime)
        self.assertFalse((self.root / 'output.zip').exists())


if __name__ == '__main__':
    unittest.main()
