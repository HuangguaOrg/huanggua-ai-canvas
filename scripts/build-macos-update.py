"""Build signed, ordered Gitee chunks of a complete macOS Tauri updater archive.

The signed descriptor authenticates version, target, order, sizes and hashes.
Nothing is uploaded and no application is installed by this script.
"""
import argparse
import bisect
from datetime import datetime, timezone
import gzip
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import struct
import subprocess
import tarfile
import tempfile
import zipfile
import zlib

ROOT = Path(__file__).resolve().parents[1]
CHANNEL = "https://gitee.com/xiang834740239/huanggua-aiagent/releases/download"
PART_BYTES = 90 * 1024 * 1024


def sign(path):
    env = dict(os.environ)
    env.setdefault("TAURI_SIGNING_PRIVATE_KEY_PASSWORD", "")
    subprocess.run(["node", str(ROOT / "node_modules/@tauri-apps/cli/tauri.js"), "signer", "sign", str(path)],
                   env=env, check=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
    return path.with_name(path.name + ".sig").read_text(encoding="utf-8").strip()


# Updaters with the HG flush bug ignore this RFC 1952 subfield and install all signed parts.
REUSE_FIELD = b"H2"
MAX_TAR_BYTES = 2 * 1024**3
RESOURCE_NAMES = ("huanggua-studio.zip", "director-desk.tar.gz")


def segment_ranges(tar_size, resources, max_raw):
    """Anchor ZIP ranges to entry names so an insertion does not shift every later match."""
    def split(start, size, name=None, entries=()):
        offsets = [offset for offset, _ in entries]
        # Separate manifest, app code and machine-specific Python files from stable dependencies.
        # The previous lexicographic ZIP layout is also a valid source for hash-checked ranges.
        cuts = set(offsets[1:2])
        if len(entries) > 1 and entries[1][1].startswith("python/"):
            for prefix in ("engine/", "python/bin/"):
                first = next((offset for offset, key in entries if key.startswith(prefix)), None)
                if first is not None:
                    cuts.add(first)
        cuts = sorted(cuts | {size})
        pos = 0
        while pos < size:
            boundary = cuts[bisect.bisect_right(cuts, pos)]
            end = min(boundary, pos + max_raw)
            if offsets and end < boundary:
                index = bisect.bisect_right(offsets, end) - 1
                if index >= 0 and offsets[index] > pos:
                    end = offsets[index]
            source = {}
            if name:
                source = {"resource": name, "offset": pos}
                if entries:
                    index = bisect.bisect_right(offsets, pos) - 1
                    if index >= 0:
                        offset, entry = entries[index]
                        source.update(entry=entry, skip=pos - offset)
            yield start + pos, end - pos, source
            pos = end

    cursor = 0
    for start, size, name, entries in sorted(resources):
        yield from split(cursor, start - cursor)
        yield from split(start, size, name, entries)
        cursor = start + size
    yield from split(cursor, tar_size - cursor)


def reusable_parts(archive, out, name, members, part_bytes):
    """Write a single gzip stream with independent, signed-transfer-sized deflate ranges."""
    # Reserve space for deflate overhead even for entirely incompressible data.
    max_raw = min(84 * 1024**2, part_bytes * 99 // 100 - 64)
    if not members or max_raw < 1:
        return None
    with tempfile.TemporaryFile() as raw, gzip.open(archive, "rb") as decoded:
        while block := decoded.read(1024**2):
            if raw.tell() + len(block) > MAX_TAR_BYTES:
                return None
            raw.write(block)
        size = raw.tell()
        resources = []
        raw.seek(0)
        with tarfile.open(fileobj=raw, mode="r:") as tar:
            for item, filename in members:
                entries = []
                if filename == "huanggua-studio.zip":
                    with tar.extractfile(item) as stream, zipfile.ZipFile(stream) as package:
                        entries = sorted((entry.header_offset, entry.filename) for entry in package.infolist())
                resources.append((item.offset_data, item.size, filename, entries))
        spans = list(segment_ranges(size, resources, max_raw))
        if len(spans) + 1 > 16:
            # Slightly larger bundles need not lose reuse just because the v1 reader allows 16 parts.
            spans = list(segment_ranges(size, resources, max_raw * 2))
            if len(spans) + 1 > 16:
                return None
        recipe = {"schema": 1, "segments": []}
        target_hash = hashlib.sha256()
        checksum = 0
        spans.reverse()
        paths = []
        while spans:
            offset, count, source = spans.pop()
            raw.seek(offset)
            data = raw.read(count)
            if len(data) != count:
                raise ValueError("Truncated application tar")
            compressor = zlib.compressobj(6, wbits=-15)
            last = not spans
            encoded = compressor.compress(data) + compressor.flush(zlib.Z_FINISH if last else zlib.Z_FULL_FLUSH)
            if len(encoded) + (8 if last else 0) > part_bytes:
                first = count // 2
                rest = dict(source)
                for field in ("offset", "skip"):
                    if field in rest:
                        rest[field] += first
                spans.extend([(offset + first, count - first, rest), (offset, first, source)])
                if len(paths) + len(spans) + 1 > 16:
                    for path in paths:
                        path.unlink()
                    return None
                continue
            target_hash.update(data)
            checksum = zlib.crc32(data, checksum)
            recipe["segments"].append(dict(source, bytes=count, sha256=hashlib.sha256(data).hexdigest()))
            if last:
                encoded += struct.pack("<II", checksum, size & 0xffffffff)
            path = out / f"{name}.part{len(paths) + 2:03}"
            path.write_bytes(encoded)
            paths.append(path)
        recipe["tarSha256"] = target_hash.hexdigest()
        payload = json.dumps(recipe, ensure_ascii=True, separators=(",", ":")).encode()
        if len(payload) + 4 > 65535 or len(payload) + 16 > part_bytes:
            for path in paths:
                path.unlink()
            return None
        extra = REUSE_FIELD + struct.pack("<H", len(payload)) + payload
        header = b"\x1f\x8b\x08\x04" + bytes(5) + b"\xff" + struct.pack("<H", len(extra)) + extra
        (out / f"{name}.part001").write_bytes(header)
        return len(paths) + 1


def build(archive, out, version, target, signer=sign, part_bytes=PART_BYTES):
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version) or len(version) > 48:
        raise ValueError("Expected a stable release version")
    arch = {"darwin-aarch64": "arm64", "darwin-x86_64": "x64"}.get(target)
    if not arch or not 0 < part_bytes <= PART_BYTES:
        raise ValueError("Unsupported platform or part size")
    size = archive.stat().st_size
    if not 0 < size <= 1024 * 1024 * 1024 or (size + part_bytes - 1) // part_bytes > 16:
        raise ValueError("Archive exceeds the client resource limits")
    # Verify the actual archive version before publishing a signed descriptor for it.
    with tarfile.open(archive, "r:gz") as tar:
        entries = tar.getmembers()
        plist_entries = [entry for entry in entries if entry.name.endswith(".app/Contents/Info.plist")]
        if len(plist_entries) != 1:
            raise ValueError("Expected one complete application bundle")
        with tar.extractfile(plist_entries[0]) as stream:
            plist = plistlib.load(stream)
        if plist.get("CFBundleShortVersionString") != version or plist.get("CFBundleIdentifier") != "com.huanggua.canvas":
            raise ValueError("Application identity or version differs from the release")
        bundle = plist_entries[0].name.removesuffix("/Contents/Info.plist")
        names = {entry.name for entry in entries}
        if not {bundle + "/Contents/MacOS/HuangGuaAI", bundle + "/Contents/_CodeSignature/CodeResources"} <= names:
            raise ValueError("Application executable or code signature is missing")
        resources = {f"{bundle}/Contents/Resources/{filename}": filename for filename in RESOURCE_NAMES}
        members = [(entry, resources[entry.name]) for entry in entries if entry.isfile() and entry.name in resources]
    out.mkdir(parents=True, exist_ok=False)
    name = f"HuangGuaAI-{version}-macos-{arch}.app.tar.gz"
    base = f"{CHANNEL}/v{version}/"
    total_hash = hashlib.sha256()
    parts = []
    count = reusable_parts(archive, out, name, members, part_bytes)
    if count is None:
        with archive.open("rb") as stream:
            count = 0
            while data := stream.read(part_bytes):
                count += 1
                (out / f"{name}.part{count:03}").write_bytes(data)
    size = 0
    for index in range(1, count + 1):
        part = out / f"{name}.part{index:03}"
        data = part.read_bytes()
        size += len(data)
        total_hash.update(data)
        parts.append({"url": base + part.name, "signature": signer(part),
                      "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()})
    if size > 1024**3:
        raise ValueError("Repacked archive exceeds the client resource limit")
    descriptor = {"schemaVersion": 1, "version": version, "target": target,
                  "totalBytes": size, "sha256": total_hash.hexdigest(), "parts": parts}
    manifest = out / (name + ".update.json")
    manifest.write_bytes((json.dumps(descriptor, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
    signature = signer(manifest)
    feed = {"version": version, "pub_date": datetime.now(timezone.utc).isoformat(),
            "platforms": {target: {"url": base + manifest.name, "signature": signature}}}
    (out / "latest-macos.json").write_bytes((json.dumps(feed, indent=2) + "\n").encode("utf-8"))
    print(f"Built {len(parts)} signed parts ({size:,} bytes) and a signed descriptor for {target}")
    return descriptor


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--target", choices=["darwin-aarch64", "darwin-x86_64"], required=True)
    args = parser.parse_args()
    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    build(args.archive.resolve(), args.out.resolve(), version, args.target)


if __name__ == "__main__":
    main()
