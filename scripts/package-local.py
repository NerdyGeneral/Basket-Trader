"""Build and package the shared Basket Studio interface for local use."""

from html.parser import HTMLParser
from pathlib import Path, PurePosixPath
import argparse
import hashlib
import importlib.util
import json
import os
import re
import subprocess
import tempfile
import zipfile


ROOT = Path(__file__).resolve().parents[1]
RUNTIME_FILES = [
    'local/network-diagnostics.mjs', 'local/diagnose-connection.mjs', 'diagnose-windows.cmd', 'docs/connection-audit-2026-11-24b.md',
    'README.md', 'docs/connection-audit-2026-11-10.md',
    'docs/connection-audit-2026-11-11.md', 'docs/connection-audit-2026-11-24.md', 'docs/qa/connection-message.jpg', 'start-windows.cmd',
    'run-local.sh', 'stop-windows.cmd', 'stop-local.sh',
    'local/server.mjs', 'local/broker-service.mjs', 'local/shutdown.mjs',
    'local/stop.mjs', 'local/legacy-windows-stop.mjs',
    'local/robinhood-mcp.mjs', 'local/connection-session.mjs',
    'lib/oauth-callback.mjs', 'lib/basket-engine.ts', 'lib/performance-service.mjs',
    'lib/tracked-baskets.mjs', 'lib/portfolio-analytics.mjs', 'lib/app-version.mjs',
]
SOURCE_FILES = [
    'local/network-diagnostics.mjs', 'local/diagnose-connection.mjs', 'diagnose-windows.cmd', 'docs/connection-audit-2026-11-24b.md',
    'package-lock.json', 'tsconfig.json', 'vite.local.config.ts', 'postcss.config.mjs',
    'local/index.html', 'local/main.tsx', 'app/page.tsx', 'app/globals.css',
    'public/favicon.svg', 'lib/basket-engine.ts', 'local/server.mjs',
    'local/broker-service.mjs', 'local/robinhood-mcp.mjs', 'README.md',
    'start-windows.cmd', 'run-local.sh', 'stop-windows.cmd', 'stop-local.sh',
    'local/shutdown.mjs', 'local/stop.mjs', 'local/legacy-windows-stop.mjs',
    'lib/local-shutdown.mjs', 'components/local-shutdown-screen.tsx',
    'lib/performance-service.mjs',
    'lib/performance-demo.ts', 'lib/tracked-baskets.mjs', 'lib/tracked-demo.ts',
    'lib/portfolio-analytics.mjs', 'lib/analytics-demo.ts', 'lib/analytics-types.ts',
    'lib/connection-refresh.mjs', 'lib/oauth-callback.mjs',
    'local/connection-session.mjs', 'docs/connection-audit-2026-11-10.md',
    'docs/connection-audit-2026-11-11.md', 'docs/connection-audit-2026-11-24.md', 'docs/qa/connection-message.jpg',
    'components/brand-mark.tsx', 'components/performance-panel.tsx',
    'components/performance.css', 'components/tracked-baskets-panel.tsx',
    'components/tracked-baskets.css', 'components/portfolio-analytics-panel.tsx',
    'components/portfolio-analytics.css', 'scripts/package-local.py',
    'scripts/fetch-windows-runtime.py', 'lib/app-version.mjs', 'tests/test_local_package.py',
]
LOCAL_TESTS = {
    'basket-engine.test.ts', 'broker-service.test.mjs', 'robinhood-mcp.test.mjs',
    'local-server.test.mjs', 'performance-service.test.mjs',
    'portfolio-analytics.test.mjs', 'connection-refresh.test.mjs',
    'oauth-callback.test.mjs', 'local-connection.test.mjs',
    'local-shutdown.test.mjs', 'local-stop.test.mjs', 'local-shutdown-client.test.mjs',
}


def digest(data):
    return hashlib.sha256(data).hexdigest()


class AssetParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.assets = []

    def handle_starttag(self, tag, attributes):
        attributes = dict(attributes)
        if tag == 'script' and attributes.get('src'):
            self.assets.append(attributes['src'])
        elif tag == 'link' and attributes.get('rel') == 'stylesheet':
            self.assets.append(attributes.get('href', ''))


def validate_web(web):
    index = web / 'index.html'
    if not index.is_file():
        raise ValueError('The local build has no index.html.')
    parser = AssetParser()
    parser.feed(index.read_text(encoding='utf-8'))
    if not any(asset.endswith('.js') for asset in parser.assets):
        raise ValueError('The local build has no JavaScript entry point.')
    if not any(asset.endswith('.css') for asset in parser.assets):
        raise ValueError('The local build has no compiled stylesheet.')
    for asset in parser.assets:
        if not asset.startswith('/assets/') or '..' in PurePosixPath(asset).parts:
            raise ValueError(f'Unsupported local asset path: {asset}')
        file = web / asset.lstrip('/')
        if not file.is_file() or not file.stat().st_size:
            raise ValueError(f'The local build is missing asset: {asset}')
        if asset.endswith('.css') and re.search(r'@(tailwind|apply|theme|utility|source)\b', file.read_text(encoding='utf-8')):
            raise ValueError('The local stylesheet contains uncompiled Tailwind directives.')
    if not (web / 'favicon.svg').is_file():
        raise ValueError('The local build has no favicon.')


def validate_runtime(runtime):
    spec = importlib.util.spec_from_file_location('basket_node_release', ROOT / 'scripts/fetch-windows-runtime.py')
    release = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(release)
    required = ['node.exe', 'LICENSE', 'runtime.json']
    if any(not (runtime / name).is_file() for name in required):
        raise ValueError('The portable runtime is incomplete; run scripts/fetch-windows-runtime.py.')
    metadata = json.loads((runtime / 'runtime.json').read_text(encoding='utf-8'))
    if (metadata.get('version') != release.VERSION
            or metadata.get('architecture') != 'x64'
            or metadata.get('platform') != 'win32'
            or metadata.get('archive_sha256') != release.ARCHIVE_SHA256):
        raise ValueError('The portable runtime does not match the pinned official release.')
    executable = (runtime / 'node.exe').read_bytes()
    if not release.is_windows_x64(executable):
        raise ValueError('The portable runtime is not a Windows x64 executable.')
    if digest(executable) != metadata.get('node_exe_sha256'):
        raise ValueError('The portable runtime executable checksum does not match.')
    if digest((runtime / 'LICENSE').read_bytes()) != metadata.get('license_sha256'):
        raise ValueError('The portable runtime license checksum does not match.')
    return metadata


def package(destination, runtime=None):
    web = ROOT / 'local/web'
    validate_web(web)
    source_files = SOURCE_FILES + [p.relative_to(ROOT).as_posix()
        for p in sorted((ROOT / 'tests').glob('*')) if p.is_file()
        and (p.name in LOCAL_TESTS or p.match('tracked*.test.mjs'))]
    for name in set(RUNTIME_FILES + source_files):
        if not (ROOT / name).is_file():
            raise ValueError(f'Required package file is missing: {name}')
    version_match = re.search(r"\bAPP_VERSION\s*=\s*['\"]([^'\"]+)['\"]", (ROOT / 'lib/app-version.mjs').read_text(encoding='utf-8'))
    if version_match is None:
        raise ValueError('The shared application version is missing.')
    application_version = version_match.group(1)
    runtime_metadata = validate_runtime(runtime) if runtime else None
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(prefix='basket-package-', suffix='.zip',
                                     dir=destination.parent, delete=False) as temporary:
        temporary_path = Path(temporary.name)
    try:
        with zipfile.ZipFile(temporary_path, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr('Basket-Studio/package.json', json.dumps({
                'name': 'basket-studio-local', 'private': True, 'type': 'module',
                'engines': {'node': '>=22.13.0'},
            }, indent=2))
            for name in RUNTIME_FILES:
                archive.write(ROOT / name, f'Basket-Studio/{name}')
            built_files = [file for file in sorted(web.rglob('*')) if file.is_file()]
            for file in built_files:
                archive.write(file, 'Basket-Studio/' + file.relative_to(ROOT).as_posix())
            manifest = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))
            manifest['scripts'] = {
                'build': 'vite build --config vite.local.config.ts',
                'start': 'node --experimental-strip-types local/server.mjs --open',
                'test': 'node --experimental-strip-types --test ' + ' '.join(
                    name for name in source_files if name.startswith('tests/')
                    and (name.endswith('.test.mjs') or name.endswith('.test.ts'))),
            }
            archive.writestr('Basket-Studio/source/package.json', json.dumps(manifest, indent=2))
            for name in source_files:
                archive.write(ROOT / name, f'Basket-Studio/source/{name}')
            if runtime:
                for name in ['node.exe', 'LICENSE', 'runtime.json']:
                    archive.write(runtime / name, f'Basket-Studio/runtime/{name}')
            start = (('Basket Studio for Windows x64\n' if runtime else 'Basket Studio local edition\n')
                     + f'Version: {application_version}\n\n'
                     + '1. Extract the entire ZIP into a folder you control.\n'
                     '2. On Windows, double-click start-windows.cmd in the main Basket-Studio folder.\n'
                     '   On macOS/Linux, use the cross-platform ZIP and run sh run-local.sh.\n'
                     '3. Keep the terminal window open while using Basket Studio.\n'
                     '4. When finished, choose Shut down local app in the app sidebar,\n'
                     '   or double-click stop-windows.cmd. Wait for confirmation.\n'
                     '   On macOS/Linux, run sh stop-local.sh.\n\n'
                     'The app opens at http://127.0.0.1:4179.\n'
                     + ('The Node.js runtime is included. No Node installation or npm setup is needed.\n'
                        if runtime else
                        'This cross-platform edition requires Node.js 22.13 or newer.\n'
                        'Use Basket-Studio-Windows.zip for a bundled Windows runtime.\n')
                     + '\nThe source subfolder contains developer files; launch from the main folder.\n'
                     'Download updates: https://github.com/NerdyGeneral/Basket-Trader/releases/latest\n'
                     'On Windows, choose Basket-Studio-Windows.zip from the release assets.\n'
                     'GitHub source ZIP downloads require a build before they can run.\n'
                     '\nYour local records are stored in local/data/order-journal.json.\n'
                     'Preserve that file when upgrading. Local and hosted records do not sync.\n'
                     'You can also type q and press Enter in the server window, or press Ctrl+C.\n'
                     'Shutdown clears sign-in tokens; reconnect after restarting.\n'
                     'Closing a browser tab alone does not stop the local server.\n'
                     'Orders already sent to Robinhood are not cancelled by shutdown.\n\n'
                     'UPGRADING FROM AN OLDER RELEASE\n'
                     'Extract this update into a new folder. Run its stop-windows.cmd first.\n'
                     'It can force-stop the verified older Basket Studio process if its\n'
                     'normal shutdown is stuck. This is not a graceful record save.\n'
                     'Wait for the port-closed confirmation before copying your journal\n'
                     'into the new local/data/ folder and running start-windows.cmd.\n'
                     'If it cannot verify the old process, it refuses to stop anything.\n'
                     'See README.md for this release\'s fixes and connection verification limits.\n'
                     'The terminal reports OAuth stages without credentials. Keep it open.\n'
                     'If sign-in fails, run diagnose-windows.cmd and share connection-diagnostics.txt.\n'
                     'Start in demo mode; no live authorization or trade was tested.\n')
            archive.writestr('Basket-Studio/START-HERE.txt', start)
            metadata = {
                'format_version': 1,
                'application_version': application_version,
                'edition': 'windows-x64-portable' if runtime else 'cross-platform',
                'runtime': runtime_metadata,
                'runtime_files': {name: digest((ROOT / name).read_bytes()) for name in RUNTIME_FILES},
                'web_assets': {file.relative_to(web).as_posix(): digest(file.read_bytes()) for file in built_files},
                'source_files': {name: digest((ROOT / name).read_bytes()) for name in source_files},
            }
            archive.writestr('Basket-Studio/PACKAGE-INFO.json', json.dumps(metadata, indent=2) + '\n')
        with zipfile.ZipFile(temporary_path) as archive:
            if archive.testzip() is not None:
                raise ValueError('ZIP integrity verification failed.')
        os.replace(temporary_path, destination)
    finally:
        temporary_path.unlink(missing_ok=True)
    return destination


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--windows-runtime', type=Path, help='Verified runtime from fetch-windows-runtime.py.')
    parser.add_argument('--windows-output', type=Path, help='Output Windows ZIP, outside public/downloads.')
    options = parser.parse_args()
    if bool(options.windows_runtime) != bool(options.windows_output):
        parser.error('--windows-runtime and --windows-output must be supplied together.')
    if options.windows_output and (ROOT / 'public').resolve() in options.windows_output.resolve().parents:
        parser.error('The portable Windows archive must be outside public/ because of hosted asset size limits.')
    vite = ROOT / 'node_modules/vite/bin/vite.js'
    if not vite.is_file():
        raise SystemExit('Install the project build dependencies before packaging.')
    # Always rebuild: an existing local/web folder may be from an older revision.
    subprocess.run(['node', str(vite), 'build', '--config', 'vite.local.config.ts'], cwd=ROOT, check=True)
    outputs = [package(ROOT / 'public/downloads/Basket-Studio.zip')]
    if options.windows_runtime:
        outputs.append(package(options.windows_output.resolve(), options.windows_runtime.resolve()))
    for output in outputs:
        print(f'{output} ({output.stat().st_size:,} bytes; SHA-256 {digest(output.read_bytes())})')


if __name__ == '__main__':
    main()
