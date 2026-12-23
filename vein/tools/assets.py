"""Write cli/assets.blood: the page and the compiled viewer as constants.

Blood has no way to embed a file, so ./build.sh runs this after compiling the viewer.
"""

from pathlib import Path

here = Path(__file__).resolve().parent.parent


def text(name):
    body = (here / 'web/static' / name).read_text()
    hashes = '#'
    while f'"{hashes}' in body:
        hashes += '#'
    return f'r{hashes}"{body}"{hashes}'


wasm = (here / 'build/vein.wasm').read_bytes()
data = ''.join(f'\\x{b:02x}' for b in wasm)
(here / 'cli/assets.blood').write_text(
    f"""/// The files of the viewer page. Written by tools/assets.py from web/; do not edit.
namespace vein.assets

pub const INDEX: str = {text('index.html')}

pub const STYLE: str = {text('style.css')}

pub const APP: str = {text('app.js')}

pub const WASM: [u8; {len(wasm)}] = b"{data}"
"""
)
