#!/usr/bin/env python3
"""Regenerate <device>/versions.json from <device>/firmware/*/. Usage: update-versions.py <device dir>"""
import json, pathlib, datetime, sys
device_dir = pathlib.Path(sys.argv[1])
fw_root = device_dir / "firmware"

def vkey(name):
    parts = []
    for x in name.split('.'):
        try:
            parts.append((0, int(x)))
        except ValueError:
            parts.append((1, x))
    return parts

# Keep the release date of versions that were already published. File
# mtimes change on every fresh checkout, so they only date new versions.
known_dates = {}
try:
    prev = json.loads((device_dir / "versions.json").read_text())
    known_dates = {v["version"]: v.get("date", "") for v in prev.get("versions", [])}
except Exception:
    pass

versions = []
if fw_root.is_dir():
    dirs = sorted(
        (d for d in fw_root.iterdir() if d.is_dir()),
        key=lambda p: vkey(p.name),
        reverse=True,
    )
    for d in dirs:
        firmware_bin = d / "firmware.bin"
        if not firmware_bin.is_file():
            continue
        # Collect all changelog files: changelog.md (en), changelog.<lang>.md (other langs)
        changelogs = {}
        for cl in d.glob("changelog*.md"):
            stem = cl.stem  # e.g. "changelog" or "changelog.de"
            if stem == "changelog":
                lang = "en"
            elif stem.startswith("changelog."):
                lang = stem.split(".", 1)[1]
            else:
                continue
            changelogs[lang] = cl.read_text()
        date = known_dates.get(d.name, "")
        if not date:
            try:
                date = datetime.date.fromtimestamp(firmware_bin.stat().st_mtime).isoformat()
            except Exception:
                date = ""
        versions.append({
            "version": d.name,
            "date": date,
            "changelog": changelogs,
        })

out = {
    "current": versions[0]["version"] if versions else None,
    "versions": versions,
}
(device_dir / "versions.json").write_text(json.dumps(out, indent=2) + "\n")
print(f"==> versions.json: {len(versions)} version(s)")
