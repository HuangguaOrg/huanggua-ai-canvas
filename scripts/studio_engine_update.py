"""Apply the pinned change from the drama-engine repository to a freshly verified desktop seed."""

import gzip
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile


PATCH = Path(__file__).resolve().parents[1] / 'runtime/studio/engine-update.patch.gz'


def apply_engine_update(engine: Path, lock: dict, *, packaged_manifest: Path | None = None):
    update = lock['engineUpdate']
    compressed = PATCH.read_bytes()
    if not re.fullmatch('[a-f0-9]{40}', update['commit']) or hashlib.sha256(compressed).hexdigest() != update['sha256']:
        raise ValueError('Studio engine update does not match its distribution lock')
    patch = gzip.decompress(compressed)
    manifest = json.loads(packaged_manifest.read_text(encoding='utf-8')) if packaged_manifest else None
    # The two audited archives use CRLF in parts of the engine. Normalize only files addressed by
    # this text patch, outside the application tree. A failed hunk leaves the seed untouched.
    with tempfile.TemporaryDirectory(prefix='hg-engine-update-') as directory:
        stage = Path(directory)
        apply = ['git', '-c', 'core.autocrlf=false', 'apply', '--whitespace=nowarn']
        names = subprocess.check_output([*apply, '--numstat', '-z'], cwd=stage, input=patch)
        paths = [row.split('\t', 2)[2] for row in names.decode('utf-8').split('\0') if row]
        if not paths or len(set(paths)) != len(paths):
            raise ValueError('Empty or duplicate Studio engine update paths')
        for name in paths:
            if not re.fullmatch(r'(?:agent_runtime_profile|alembic|lib|server)/[.a-zA-Z0-9_/-]+\.(?:md|py)', name) or '..' in Path(name).parts:
                raise ValueError('Unexpected path in Studio engine update')
            source = engine / name
            if source.exists():
                if not source.resolve().is_relative_to(engine.resolve()):
                    raise ValueError('Invalid Studio engine source path')
                target = stage / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(source.read_bytes().replace(b'\r\n', b'\n'))
        subprocess.run(apply, cwd=stage, input=patch, check=True)
        for name in paths:
            source, target = stage / name, engine / name
            if source.is_file():
                data = source.read_bytes()
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)
                if manifest is not None:
                    manifest['files']['engine/' + name] = hashlib.sha256(data).hexdigest()
            else:
                target.unlink()
                if manifest is not None:
                    del manifest['files']['engine/' + name]
    revision = (update['commit'] + '\n').encode('ascii')
    (engine / 'huanggua-engine-revision.txt').write_bytes(revision)
    if packaged_manifest and manifest is not None:
        manifest['files']['engine/huanggua-engine-revision.txt'] = hashlib.sha256(revision).hexdigest()
        packaged_manifest.write_bytes((json.dumps(manifest, ensure_ascii=False, indent=2) + '\n').encode())
    print(f"Studio engine {update['commit'][:12]} applied to {len(paths)} source files.")
