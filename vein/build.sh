#!/usr/bin/env bash
# Builds build/vein: the viewer to WebAssembly, the page into Blood source, then the program.
#
#   ./build.sh           everything (the viewer needs clang and wasm-ld 19 or newer)
#   ./build.sh native    only the program, with the viewer as committed in cli/assets.blood
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p build

newest() { # the newest installed version of a tool, 19 or later
    for v in 22 21 20 19; do
        if command -v "$1-$v" >/dev/null; then echo "$1-$v"; return; fi
    done
    echo "$1"
}

if [ "${1:-all}" != native ]; then
    BLOOD_CC="${BLOOD_WASM_CC:-$(newest clang)}" BLOOD_WASM_LD="${BLOOD_WASM_LD:-$(newest wasm-ld)}" \
        blood build web --target wasm32-unknown-unknown --emit cdylib -o build/vein.wasm
    python3 tools/assets.py
fi
blood build cli -o build/vein
