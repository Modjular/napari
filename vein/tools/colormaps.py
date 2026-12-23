"""Write core/colormap_data.blood from the tables napari ships.

Run from the vein folder: python3 tools/colormaps.py
"""

import ast
from pathlib import Path

here = Path(__file__).resolve().parent.parent
maps = here.parent / 'src/napari/utils/colormaps'


def tables(path):
    """Literal lists assigned at the top level of a module."""
    out = {}
    for node in ast.parse(path.read_text()).body:
        if isinstance(node, ast.Assign) and isinstance(node.value, ast.List):
            out[node.targets[0].id] = ast.literal_eval(node.value)
    return out


listed = tables(maps / 'vendored/_cm_listed.py')
bop = tables(maps / 'bop_colors.py')
chosen = {
    'BOP_BLUE': bop['bop_blue'],
    'BOP_ORANGE': bop['bop_orange'],
    'BOP_PURPLE': bop['bop_purple'],
    'CIVIDIS': listed['_cividis_data'],
    'INFERNO': listed['_inferno_data'],
    'MAGMA': listed['_magma_data'],
    'PLASMA': listed['_plasma_data'],
    'TURBO': listed['_turbo_data'],
    'TWILIGHT': listed['_twilight_data'],
    'VIRIDIS': listed['_viridis_data'],
}
lines = [
    '/// Colormap tables as 256 RGB triples. Written by tools/colormaps.py from the tables napari ships;',
    '/// edit that script instead of this file.',
    'namespace vein.core.tables',
]
for name, rows in chosen.items():
    picked = [rows[round(i * (len(rows) - 1) / 255)] for i in range(256)]
    data = ''.join(f'\\x{round(c * 255):02x}' for row in picked for c in row[:3])
    lines += ['', f'pub const {name}: [u8; 768] = b"{data}"']
(here / 'core/colormap_data.blood').write_text('\n'.join(lines) + '\n')
