"""Fetch the pinned, official Node.js runtime for the portable Windows build."""

from pathlib import Path
import argparse
import hashlib
import json
import shutil
import struct
import tempfile
import urllib.request
import zipfile


VERSION = '24.22.2'
ARCHIVE = f'node-v{VERSION}-win-x64.zip'
# Published at https://nodejs.org/dist/v24.22.2/SHASUMS256.txt.
ARCHIVE_SHA256 = 'ca1bff5d8ead13c9f2ea404a176db46bd430704d5b5113734049fa365e7799e2'
BASE_URL = f'https://nodejs.org/dist/v{VERSION}'


def sha256(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def is_windows_x64(data):
    if len(data) < 64 or data[:2] != b'MZ':
        return False
    pe_offset = struct.unpack_from('<I', data, 0x3c)[0]
    return (pe_offset + 6 <= len(data)
            and data[pe_offset:pe_offset + 4] == b'PE\0\0'
            and struct.unpack_from('<H', data, pe_offset + 4)[0] == 0x8664)


def fetch(destination):
    destination.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='node-download-', dir=destination.parent) as temporary:
        archive_path = Path(temporary) / ARCHIVE
        with urllib.request.urlopen(f'{BASE_URL}/{ARCHIVE}', timeout=60) as response:
            with archive_path.open('wb') as output:
                shutil.copyfileobj(response, output)
        if sha256(archive_path) != ARCHIVE_SHA256:
            raise ValueError('Official Node archive checksum does not match the pinned release.')
        prefix = f'node-v{VERSION}-win-x64/'
        with zipfile.ZipFile(archive_path) as archive:
            executable = archive.read(prefix + 'node.exe')
            license_text = archive.read(prefix + 'LICENSE')
        if not is_windows_x64(executable):
            raise ValueError('Downloaded runtime is not a Windows x64 executable.')
        (destination / 'node.exe').write_bytes(executable)
        (destination / 'LICENSE').write_bytes(license_text)
        metadata = {
            'name': 'Node.js',
            'version': VERSION,
            'platform': 'win32',
            'architecture': 'x64',
            'download_url': f'{BASE_URL}/{ARCHIVE}',
            'official_shasums_url': f'{BASE_URL}/SHASUMS256.txt',
            'archive_sha256': ARCHIVE_SHA256,
            'node_exe_sha256': hashlib.sha256(executable).hexdigest(),
            'license_sha256': hashlib.sha256(license_text).hexdigest(),
        }
        (destination / 'runtime.json').write_text(json.dumps(metadata, indent=2) + '\n', encoding='utf-8')
    return destination


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=Path(__file__).resolve().parents[1]
                        / '.runtime-cache' / f'node-v{VERSION}-win-x64')
    options = parser.parse_args()
    result = fetch(options.output.resolve())
    print(f'Verified official Node.js {VERSION} Windows x64 runtime: {result}')
