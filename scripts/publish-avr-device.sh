#!/usr/bin/env bash
# Publish the firmware of a controller with an ATmega (the older All-In-One
# Controller): build it, store the plain image as <device>/firmware/<version>/firmware.bin,
# point manifest.json at it and regenerate versions.json and the landing page.
# publish-device.sh does this for the ESP32 controllers, which need other files.
#
# Usage: ./scripts/publish-avr-device.sh <device> <version> <firmware checkout>
# Write the changelog*.md files into the version's directory first or after, then run again.
set -euo pipefail
[[ $# -eq 3 ]] || { sed -n '2,9p' "$0" >&2; exit 64; }
device="$1"; version="$2"; source_dir="$(cd "$3" && pwd)"
repo_root="$(cd "$(dirname "$0")/.." && pwd)"
device_dir="$repo_root/$device"
out="$device_dir/firmware/$version"

[[ -z "$(git -C "$source_dir" status --porcelain)" ]] || { echo "Error: $source_dir has uncommitted changes" >&2; exit 1; }
( cd "$source_dir" && pio run )
mkdir -p "$out"
python3 - "$source_dir"/.pio/build/*/firmware.hex "$out/firmware.bin" <<'PY'
import sys
image, base = {}, 0
for line in open(sys.argv[1]):
    rec = bytes.fromhex(line.strip()[1:])
    n, addr, kind, data = rec[0], rec[1] << 8 | rec[2], rec[3], rec[4:-1]
    if sum(rec) & 0xFF:
        sys.exit("Error: bad checksum in the .hex file")
    if kind == 0:
        image.update({base + addr + i: b for i, b in enumerate(data)})
    elif kind == 2:
        base = (data[0] << 8 | data[1]) << 4
    elif kind == 4:
        base = (data[0] << 8 | data[1]) << 16
size = max(image) + 1
if size > 0x7E00:
    sys.exit(f"Error: {size} bytes would overwrite the bootloader")
open(sys.argv[2], "wb").write(bytes(image.get(i, 0xFF) for i in range(size)))
print(f"==> firmware.bin: {size} bytes")
PY
git -C "$source_dir" rev-parse HEAD > "$out/source-sha.txt"
tmp=$(mktemp); jq --arg v "$version" '.version = $v' "$device_dir/manifest.json" > "$tmp" && cat "$tmp" > "$device_dir/manifest.json" && rm "$tmp"
python3 "$repo_root/scripts/update-versions.py" "$device_dir"
"$repo_root/scripts/update-landing.sh"
