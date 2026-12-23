"""Times vein, or compares two builds of it.

    python tests/bench.py FOLDER build/vein [OTHER] [--only NAME] [--runs N]

FOLDER keeps the test images (about 2 GB) between runs. With two builds every run times both, one
after the other, so that whatever else the machine does hits both. Prints medians and what the
second is relative to the first."""

import argparse
import statistics
import sys
import time
from pathlib import Path

import numcodecs
import numpy as np
import tifffile
import zarr

sys.path.insert(0, str(Path(__file__).parent))
from conformance import Server  # noqa: E402

SIDE = 16384


def make(folder):
    """Writes the images that are not there yet."""
    folder.mkdir(exist_ok=True)
    rng = np.random.default_rng(0)
    if not (folder / 'plane.zarr').exists():
        y, x = np.ogrid[:SIDE, :SIDE]
        plane = ((np.sin(y / 300) * np.cos(x / 200) + 1) * 2000).astype('u2') + rng.poisson(100, (SIDE, SIDE)).astype('u2')
        tifffile.imwrite(folder / 'plain.tif', plane, tile=(512, 512))
        tifffile.imwrite(folder / 'lzw.tif', plane, tile=(512, 512), compression='lzw', predictor=True)
        tifffile.imwrite(folder / 'deflate.tif', plane, tile=(512, 512), compression='deflate', predictor=True)
        store = zarr.create_array(str(folder / 'plane.zarr'), shape=plane.shape, dtype='u2', chunks=(1024, 1024), zarr_format=2, compressors=numcodecs.Blosc('zstd', 5, 1))
        store[...] = plane
    if not (folder / 'volume.zarr').exists():
        volume = rng.integers(0, 100, (512, 512, 512), 'u2')
        blob = (np.exp(-((np.indices((72, 72, 72)) - 36) ** 2).sum(0) / 200) * 3000).astype('u2')
        for z, y, x in rng.integers(0, 440, (500, 3)):
            volume[z : z + 72, y : y + 72, x : x + 72] += blob
        tifffile.imwrite(folder / 'volume.tif', volume, metadata={'axes': 'ZYX'})
        store = zarr.create_array(str(folder / 'volume.zarr'), shape=volume.shape, dtype='u2', chunks=(64, 128, 128), zarr_format=2, compressors=numcodecs.Blosc('lz4', 5, 1))
        store[...] = volume


def shot(server, coarse, angles=(20, 30, 10)):
    camera = {'home': True, 'center': [0, 0, 0], 'zoom': 1, 'angles': angles}
    server.post('/api/shot', {'id': 1, 'canvas': {'wide': 1400, 'high': 900, 'ratio': 1}, 'camera': camera, 'coarse': coarse})


def edit(server, change):
    server.post('/api/edit', {'client': 'bench', 'edits': [change]})


def timed(action):
    start = time.perf_counter()
    action()
    return time.perf_counter() - start


def overview(name):
    def run(binary, folder):
        server = Server(binary, folder / name)
        try:
            # The level a window of 1024 pixels opens with: four tiles, one after the other.
            yield 'first tile', timed(lambda: server.get('/api/tile/1/5/0/0?c=0,1&i=0,0'))
            yield 'peak MB', int(Path(f'/proc/{server.process.pid}/status').read_text().split('VmHWM:')[1].split()[0]) / 1000
        finally:
            server.close()

    return run


def solid(name):
    def run(binary, folder):
        server = Server(binary, folder / name)
        try:
            edit(server, {'Solid': {'on': True}})
            yield 'first rough', timed(lambda: shot(server, True))
            yield 'first sharp', timed(lambda: shot(server, False))
            for style in ('mip', 'iso', 'translucent'):
                edit(server, {'Set': {'layer': 1, 'to': {'Rendering': {'name': style}}}})
                for coarse in (True, False):
                    turns = [timed(lambda a=a: shot(server, coarse, a)) for a in ((0, 0, 0), (20, 30, 10), (50, 60, 0), (90, 5, 40))]
                    yield f'{style} {"rough" if coarse else "sharp"}', statistics.mean(turns)
            yield 'peak MB', int(Path(f'/proc/{server.process.pid}/status').read_text().split('VmHWM:')[1].split()[0]) / 1000
        finally:
            server.close()

    return run


CASES = {name: overview(name) for name in ('plain.tif', 'lzw.tif', 'deflate.tif', 'plane.zarr')}
CASES |= {name: solid(name) for name in ('volume.tif', 'volume.zarr')}


def main():
    parser = argparse.ArgumentParser(usage=__doc__)
    parser.add_argument('folder', type=Path)
    parser.add_argument('builds', type=Path, nargs='+')
    parser.add_argument('--only', default='')
    parser.add_argument('--runs', type=int, default=3)
    options = parser.parse_args()
    make(options.folder)
    builds = [b.resolve() for b in options.builds]
    for name, case in CASES.items():
        if options.only not in name:
            continue
        found = {}
        for turn in range(options.runs):
            for build in builds[:: 1 if turn % 2 else -1]:
                for what, value in case(build, options.folder):
                    found.setdefault(what, {}).setdefault(build, []).append(value)
        for what, by in found.items():
            middle = [statistics.median(by[b]) for b in builds]
            unit = (lambda v: f'{v:9.0f}   ') if what.endswith('MB') else (lambda v: f'{v * 1000:9.0f} ms')
            ratio = f'  × {middle[1] / middle[0]:.2f}' if len(middle) > 1 else ''
            spread = f'  ({min(by[builds[-1]]) / middle[-1]:.2f}–{max(by[builds[-1]]) / middle[-1]:.2f})'
            print(f'{name:12} {what:18}', *(unit(v) for v in middle), ratio + spread, flush=True)


if __name__ == '__main__':
    main()
