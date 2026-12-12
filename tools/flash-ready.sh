#!/usr/bin/env bash
# One-command flasher for prebuilt M5Stack StopWatch (ESP32-S3) or Tab5 (ESP32-P4)
# Live2D Oxide firmware + pre-packed `storage.bin` (with Sora .l2d.pak).
#
# Usage:
#   ./tools/flash-ready.sh stopwatch /dev/cu.usbmodem1101
#   ./tools/flash-ready.sh tab5      /dev/cu.usbmodem1101
set -euo pipefail

TARGET="${1:-stopwatch}"
PORT="${2:-}"
BAUD="${3:-921600}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

if [[ -z "$PORT" ]]; then
  echo "Usage: $0 <stopwatch|tab5> <serial-port> [baud=921600]"
  echo "Detected USB serial ports:"
  ls /dev/cu.usb* 2>/dev/null || echo "  (none found)"
  exit 1
fi

if [[ "$TARGET" == "stopwatch" ]]; then
  DIR="$ROOT/dist/flash-stopwatch"
  python3 -m esptool --chip esp32s3 --port "$PORT" --baud "$BAUD" \
    --before default-reset --after hard-reset write-flash \
    --flash-mode dio --flash-size 16MB --flash-freq 80m \
    0x0        "$DIR/bootloader.bin" \
    0x8000     "$DIR/partition-table.bin" \
    0x10000    "$DIR/stopwatch_live2d.bin" \
    0xC10000   "$DIR/stopwatch-storage.bin"
elif [[ "$TARGET" == "tab5" ]]; then
  DIR="$ROOT/dist/flash-tab5"
  python3 -m esptool --chip esp32p4 --port "$PORT" --baud "$BAUD" \
    --before default-reset --after hard-reset write-flash \
    --flash-mode dio --flash-size 16MB --flash-freq 80m \
    0x2000     "$DIR/bootloader.bin" \
    0x8000     "$DIR/partition-table.bin" \
    0x10000    "$DIR/tab5_live2d.bin"
else
  echo "Unknown target: $TARGET (expected stopwatch or tab5)"
  exit 1
fi
