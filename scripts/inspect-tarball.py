"""Validate actual install tar bytes without extracting or executing them."""
import hashlib
import json
from pathlib import Path, PurePosixPath
import sys
import tarfile
import xml.etree.ElementTree as ET

archive_path = Path(sys.argv[1])
root = Path(__file__).resolve().parent.parent
with tarfile.open(archive_path, 'r:gz') as archive:
    members = archive.getmembers()
    assert len({member.name for member in members}) == len(members), 'duplicate members'
    for member in members:
        assert member.isfile() and member.name.startswith('package/'), 'regular package files only'
        assert '..' not in PurePosixPath(member.name).parts, 'unsafe member'
        relative = member.name[len('package/'):]
        data = archive.extractfile(member).read()
        data.decode('utf-8')
        assert data == (root / relative).read_bytes(), 'tar differs from reviewed source: ' + relative
    package = json.load(archive.extractfile('package/package.json'))
    assert package['name'] == '@cmccjiang/dsh-memory-watchdog'
    assert package['version'] == '0.11.1-preview.1'
    license_text = archive.extractfile('package/LICENSE').read().decode('utf-8')
    assert 'Copyright (c) 2026 elegant01' in license_text
    icon = archive.extractfile('package/icon.svg').read()
    assert len(icon) <= 256 * 1024
    svg = ET.fromstring(icon)
    assert svg.tag == '{http://www.w3.org/2000/svg}svg'
    for element in svg.iter():
        assert element.tag.split('}')[-1] not in {'script', 'foreignObject', 'image', 'use'}
        assert all(not name.lower().startswith('on') for name in element.attrib)
print(json.dumps({'ok': True, 'regularFiles': len(members), 'sourceBytesMatch': True,
                  'svgXmlValid': True, 'sha256': hashlib.sha256(archive_path.read_bytes()).hexdigest()}, indent=2))
