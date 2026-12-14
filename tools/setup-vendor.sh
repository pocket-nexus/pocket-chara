#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VENDOR="$ROOT/vendor"
mkdir -p "$VENDOR"

QJS_URL="${POCKET_CHARA_QJS_REPO:-https://github.com/Eric-Song-Nop/quickjs-oxide.git}"
QJS_REF="${POCKET_CHARA_QJS_REF:-feat/pocket-chara}"

POCKETJS_URL="${POCKET_CHARA_POCKETJS_REPO:-https://github.com/Eric-Song-Nop/pocketjs.git}"
POCKETJS_REF="${POCKET_CHARA_POCKETJS_REF:-feat/pocket-chara}"

FW_URL="${POCKET_CHARA_FW_REPO:-https://github.com/Eric-Song-Nop/m5stack-firmware.git}"
FW_REF="${POCKET_CHARA_FW_REF:-feat/pocket-chara}"

clone_or_update() {
  local dir="$1" url="$2" ref="$3"
  if [ -d "$dir/.git" ]; then
    echo "==> Updating $(basename "$dir") ($ref)"
    git -C "$dir" fetch origin "$ref"
    git -C "$dir" checkout -B "$ref" "origin/$ref"
  else
    echo "==> Cloning $(basename "$dir") ($url @ $ref)"
    git clone --branch "$ref" --single-branch "$url" "$dir"
  fi
}

clone_or_update "$VENDOR/quickjs-oxide" "$QJS_URL" "$QJS_REF"
clone_or_update "$VENDOR/pocketjs" "$POCKETJS_URL" "$POCKETJS_REF"
clone_or_update "$VENDOR/m5stack-firmware" "$FW_URL" "$FW_REF"

mkdir -p "$VENDOR/m5stack-firmware/third_party"
if [ ! -L "$VENDOR/m5stack-firmware/third_party/pocketjs" ]; then
  rm -rf "$VENDOR/m5stack-firmware/third_party/pocketjs"
  ln -s ../../pocketjs "$VENDOR/m5stack-firmware/third_party/pocketjs"
fi

echo "==> Installing JS dependencies in vendor/pocketjs"
(cd "$VENDOR/pocketjs" && bun install)

echo "==> Building quickjs-oxide CLI (qjs + qjsc --features ui)"
(cd "$VENDOR/quickjs-oxide" && cargo build --release -p quickjs-oxide-cli --features ui --bin qjs --bin qjsc)

if command -v wasm-bindgen >/dev/null 2>&1; then
  echo "==> Building quickjs-oxide WASM package for web simulator (target/web-pkg)"
  (
    cd "$VENDOR/quickjs-oxide"
    cargo build --release --target wasm32-unknown-unknown -p quickjs-oxide-web
    mkdir -p target/web-pkg
    wasm-bindgen --target web --out-dir target/web-pkg target/wasm32-unknown-unknown/release/quickjs_oxide_web.wasm
  )
else
  echo "Note: wasm-bindgen not found; skipping web simulator WASM build (install with: cargo install wasm-bindgen-cli --version 0.2.126 --locked)"
fi

echo "✓ vendor/ toolchain ready for pocket-chara"
