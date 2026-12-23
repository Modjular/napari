"""Write cli/assets.blood: the page and the compiled viewer as constants.

Blood has no way to embed a file, so ./build.sh runs this after compiling the viewer. The viewer
is compressed, which it stays on its way to the browser.
"""

import gzip
from pathlib import Path

here = Path(__file__).resolve().parent.parent
files = sorted((here / 'web/static').iterdir()) + [here / 'build/vein.wasm']


def constant(number, path):
    data = path.read_bytes()
    if path.suffix == '.wasm':
        data = gzip.compress(data, 9, mtime=0)
        body = ''.join(f'\\x{b:02x}' for b in data)
        return f'priv const FILE_{number}: [u8; {len(data)}] = b"{body}"'
    text = data.decode()
    hashes = '#'
    while f'"{hashes}' in text:
        hashes += '#'
    return f'priv const FILE_{number}: str = r{hashes}"{text}"{hashes}'


constants = '\n\n'.join(constant(i, path) for i, path in enumerate(files))
arms = '\n'.join(f'        "{path.name}" => .Some(copy(FILE_{i})),' for i, path in enumerate(files))
(here / 'cli/assets.blood').write_text(
    f"""/// The files of the viewer page. Written by tools/assets.py from web/; do not edit.
namespace vein.assets

pub fn file(name: str) -> Option<Vec<u8>> {{
    match name {{
{arms}
        _ => .None,
    }}
}}

priv fn copy(bytes: [u8]) -> Vec<u8> {{ bytes.to_vec() }}

{constants}
"""
)
