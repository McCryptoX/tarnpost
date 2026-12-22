#!/usr/bin/env python3
"""Builds clean Chrome and Firefox release ZIP archives for Tarnpost."""

import json
import os
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"


def iter_release_files():
    for folder_name in ("_locales", "src", "icons"):
        base = ROOT / folder_name
        if not base.exists():
            continue
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = sorted(
                d for d in dirnames if d != "source" and not d.startswith(".")
            )
            for filename in sorted(filenames):
                if filename == ".DS_Store" or filename.startswith("."):
                    continue
                path = Path(dirpath) / filename
                rel = path.relative_to(ROOT).as_posix()
                yield path, rel


def build_zip(output_path: Path, manifest_path: Path):
    with zipfile.ZipFile(output_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.write(manifest_path, arcname="manifest.json")
        for full_path, rel_path in iter_release_files():
            zf.write(full_path, arcname=rel_path)


def main():
    chrome_manifest = ROOT / "manifest.json"
    firefox_manifest = ROOT / "manifest.firefox.json"

    chrome_data = json.loads(chrome_manifest.read_text(encoding="utf-8"))
    firefox_data = json.loads(firefox_manifest.read_text(encoding="utf-8"))

    version = chrome_data.get("version")
    if not version or version != firefox_data.get("version"):
        raise SystemExit(
            f"Version mismatch: manifest.json={version} vs manifest.firefox.json={firefox_data.get('version')}"
        )

    DIST.mkdir(parents=True, exist_ok=True)

    chrome_zip = DIST / f"tarnpost-{version}.zip"
    firefox_zip = DIST / f"tarnpost-{version}-firefox.zip"

    build_zip(chrome_zip, chrome_manifest)
    build_zip(firefox_zip, firefox_manifest)

    print(f"Built {chrome_zip.relative_to(ROOT)}")
    print(f"Built {firefox_zip.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
