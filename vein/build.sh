#!/usr/bin/env bash
# Builds build/vein: the viewer to WebAssembly, the page into Blood source, then the program.
#
#   ./build.sh           everything (the viewer needs clang and wasm-ld 19 or newer)
#   ./build.sh native    only the program, with the viewer as committed in cli/assets.blood
#   ./build.sh portable  like native, but for older Linux systems too (x86-64, glibc 2.25 or newer)
#
# A program normally needs a glibc about as new as the one it was linked with, so build with
# `portable` when it will run on another machine.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p build
mode="${1:-all}"
case "$mode" in all | native | portable) ;; *) echo "usage: ./build.sh [native|portable]" >&2; exit 2 ;; esac

newest() { # the newest installed version of a tool, 19 or later
    for v in 22 21 20 19; do
        if command -v "$1-$v" >/dev/null; then echo "$1-$v"; return; fi
    done
    echo "$1"
}

# Copies files of one Ubuntu 20.04 package into build/glibc/link, checking the package by its hash.
unpack() { # file name, SHA-256, folder in the package, files
    local deb="build/glibc/$1" path="pool/main/g/glibc/$1"
    if ! echo "$2  $deb" | sha256sum --check --status 2>/dev/null; then
        # Ubuntu moves releases to the second address once they are retired.
        curl -fsSL -o "$deb" "http://archive.ubuntu.com/ubuntu/$path" ||
            curl -fsSL -o "$deb" "http://old-releases.ubuntu.com/ubuntu/$path"
        echo "$2  $deb" | sha256sum --check --quiet
    fi
    local names=("${@:4}")
    ar p "$deb" data.tar.xz | tar -xJ -C build/glibc/link --strip-components="$(tr -cd / <<<"$3/" | wc -c)" "${names[@]/#/$3/}"
}

# Fills build/glibc/link with what the linker needs from glibc 2.31.
old_glibc() {
    local to=build/glibc/link
    rm -rf "$to"
    mkdir -p "$to"
    unpack libc6_2.31-0ubuntu9_amd64.deb 847a68e5f1ec2cd4e6fc191c5eaf0547445dd5c473c7617c068ba4441f63b292 \
        ./lib/x86_64-linux-gnu {libc,ld,libm,libdl,libpthread,librt}-2.31.so
    unpack libc6-dev_2.31-0ubuntu9_amd64.deb adb78f38fb00c76af4384be7a4c5f41da242e05bea6b0483e03b7e0c86738477 \
        ./usr/lib/x86_64-linux-gnu crt1.o Scrt1.o crti.o crtn.o libc_nonshared.a
    mv "$to/libc-2.31.so" "$to/libc.so.6"
    mv "$to/ld-2.31.so" "$to/ld-linux-x86-64.so.2"
    for name in m dl pthread rt; do mv "$to/lib$name-2.31.so" "$to/lib$name.so"; done
    echo 'GROUP ( libc.so.6 libc_nonshared.a AS_NEEDED ( ld-linux-x86-64.so.2 ) )' >"$to/libc.so"
}

# Writes build/cc: the C compiler with extra flags for linking. Packed relocations would make the
# program need glibc 2.36, for nothing but a slightly smaller file.
linking_cc() { # flags before, flags after
    {
        echo '#!/bin/sh'
        echo 'for a in "$@"; do case $a in -E|--version|-dumpmachine|-c|-S)' "exec $cc" '"$@" ;; esac; done'
        echo "exec $cc $1" '"$@"' "$2 -Wl,-z,nopack-relative-relocs"
    } >build/cc
    chmod +x build/cc
}

if [ "$mode" = all ]; then
    BLOOD_CC="${BLOOD_WASM_CC:-$(newest clang)}" BLOOD_WASM_LD="${BLOOD_WASM_LD:-$(newest wasm-ld)}" \
        blood build web --target wasm32-unknown-unknown --emit cdylib -o build/vein.wasm
    python3 tools/assets.py
fi

if [ "$(uname -s)" != Linux ]; then
    if [ "$mode" = portable ]; then echo "portable builds are made on Linux" >&2; exit 1; fi
    blood build cli --opt 3 -o build/vein
    exit
fi

cc="${BLOOD_CC:-clang}"
# Lets the system name a CPU without AVX2 as the problem instead of crashing on it.
note=
if [ "$(uname -m)" = x86_64 ] && [ -z "${BLOOD_CPU:-}" ]; then note=-Wl,-z,x86-64-v3; fi
if [ "$mode" = portable ]; then
    if [ "$(uname -m)" != x86_64 ]; then echo "portable builds are made on x86-64" >&2; exit 1; fi
    old_glibc
    linking_cc "'-B$PWD/build/glibc/link' '-L$PWD/build/glibc/link'" "-Wl,--as-needed -lpthread -ldl -lm $note"
else
    linking_cc "" "$note"
fi
BLOOD_CC="$PWD/build/cc" blood build cli --opt 3 -o build/vein

if command -v objdump >/dev/null; then
    versions=$(objdump -p build/vein | grep -o 'GLIBC_[0-9A-Z][0-9A-Z_.]*' | sort -Vu)
    if grep -q GLIBC_ABI_DT_RELR <<<"$versions"; then
        echo "build/vein still has packed relocations and needs glibc 2.36; try another linker" >&2
        exit 1
    fi
    echo "build/vein needs glibc $(grep -o '[0-9.]*$' <<<"$versions" | tail -1) or newer"
fi
