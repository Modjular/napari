"""Compare what vein serves with what the reference Python libraries wrote.

Writes images with tifffile, zarr and pillow into a scratch folder, serves them with the real
binary and checks every full resolution tile, plus the computed overview levels.

    pip install numpy tifffile imagecodecs zarr numcodecs pillow
    python tests/conformance.py build/vein
"""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from itertools import product
from pathlib import Path

import numcodecs
import numpy as np
import tifffile
import zarr
from PIL import Image

TILE = 512
WAIT = 30  # seconds for one request
rng = np.random.default_rng(7)
# Keeps the notes of these servers away from the viewers of whoever runs the tests.
ENV = {**os.environ, 'XDG_RUNTIME_DIR': tempfile.mkdtemp(prefix='vein-notes-')}


def smooth(shape, dtype):
    """Compressible data that still differs in every plane."""
    dtype = np.dtype(dtype)
    grid = np.indices(shape).astype('f8')
    wave = sum(np.sin(g / (9 + 4 * i)) for i, g in enumerate(grid)) / len(shape)
    wave = wave + rng.normal(0, 0.02, shape)
    if dtype.kind == 'f':
        return (wave * 1000).astype(dtype)
    if dtype.kind == 'b':
        return wave > 0
    info = np.iinfo(dtype)
    span = min(int(info.max), 2**40)
    low = -span if info.min < 0 else 0
    return np.clip((wave + 1) / 2 * (span - low) + low, low, span).astype(dtype)


def tiff_cases(root):
    gray = smooth((600, 700), 'u2')
    rgb = smooth((530, 600, 3), 'u1')

    def tiff(name, data, expect=None, **kwargs):
        path = root / f'{name}.tif'
        writer = {k: kwargs.pop(k) for k in ('bigtiff', 'byteorder', 'imagej', 'ome') if k in kwargs}
        tifffile.imwrite(path, data, **writer, **kwargs)
        return name, path, data if expect is None else expect

    for dtype in ('bool', 'u1', 'i1', 'u2', 'i2', 'u4', 'i4', 'u8', 'i8', 'f2', 'f4', 'f8'):
        yield tiff(f'plain_{dtype}', smooth((40, 600), dtype), photometric='minisblack')
    for codec in ('lzw', 'zlib', 'packbits', 'zstd', 'adobe_deflate'):
        yield tiff(f'strips_{codec}', gray, compression=codec, rowsperstrip=17)
        yield tiff(f'tiles_{codec}', gray, compression=codec, tile=(128, 256))
        yield tiff(f'rgb_{codec}', rgb, compression=codec, tile=(256, 256), photometric='rgb')
    for dtype in ('u1', 'u2', 'u4', 'u8'):
        yield tiff(f'hdiff_{dtype}', smooth((300, 520), dtype), compression='lzw', predictor=2)
    yield tiff('hdiff_rgb16', smooth((300, 520, 3), 'u2'), compression='zlib', predictor=2, photometric='rgb')
    yield tiff('hdiff_be', gray, compression='zlib', predictor=2, byteorder='>')
    for dtype in ('f2', 'f4', 'f8'):
        yield tiff(f'fdiff_{dtype}', smooth((300, 520), dtype), compression='zlib', predictor=3)
        yield tiff(f'fdiff_be_{dtype}', smooth((300, 520), dtype), compression='zlib', predictor=3, byteorder='>')
    yield tiff('big_endian', gray, byteorder='>')
    yield tiff('big_tiff', gray, bigtiff=True, tile=(256, 256))
    yield tiff('one_strip', smooth((1300, 900), 'u2'), rowsperstrip=1300)
    yield tiff('planar_rgb', np.moveaxis(rgb, -1, 0), expect=rgb, planarconfig='separate', photometric='rgb')
    yield tiff('stack', smooth((5, 300, 520), 'u2'), photometric='minisblack')
    yield tiff('shaped', smooth((3, 4, 100, 120), 'u2'), photometric='minisblack')
    yield tiff('imagej', smooth((3, 4, 2, 100, 120), 'u2'), imagej=True, metadata={'axes': 'TZCYX'})
    yield tiff('ome_tczyx', smooth((3, 2, 4, 100, 120), 'u2'), ome=True, metadata={'axes': 'TCZYX'}, photometric='minisblack')
    yield tiff('ome_zcyx', smooth((4, 2, 100, 120), 'f4'), ome=True, metadata={'axes': 'ZCYX'}, photometric='minisblack')
    yield tiff('samples5', smooth((5, 200, 300), 'u2'), planarconfig='separate', photometric='minisblack', metadata=None)
    chunky = smooth((200, 300, 5), 'u2')
    yield tiff('samples5_chunky', chunky, expect=np.moveaxis(chunky, -1, 0), planarconfig='contig', photometric='minisblack', metadata=None)

    # ImageJ hyperstacks over 4 GiB have a single directory; a small file with the same layout.
    data = smooth((6, 90, 110), 'u2')
    path = root / 'imagej_contiguous.tif'
    tifffile.imwrite(path, data, imagej=True, metadata={'axes': 'ZYX'})
    with tifffile.TiffFile(path, mode='r+b') as tif:
        first = tif.pages[0]
        end = first.offset + 2 + 12 * len(first.tags)
        contiguous = first.dataoffsets[0] + data.nbytes <= path.stat().st_size and all(
            p.dataoffsets[0] == first.dataoffsets[0] + i * data[0].nbytes for i, p in enumerate(tif.pages)
        )
        order = '>' if tif.byteorder == '>' else '<'
    if contiguous:
        raw = bytearray(path.read_bytes())
        raw[end : end + 4] = np.array(0, order + 'u4').tobytes()
        path.write_bytes(raw)
        yield 'imagej_contiguous', path, data

    # Lossy, so compared with tolerance against tifffile's own decoding.
    for name, source, photometric in (('jpeg_gray', smooth((512, 600), 'u1'), 'minisblack'), ('jpeg_ycbcr', rgb, 'ycbcr'), ('jpeg_rgb', rgb, 'rgb')):
        path = root / f'{name}.tif'
        tifffile.imwrite(path, source, compression='jpeg', tile=(256, 256), photometric=photometric)
        yield name, path, tifffile.imread(path)

    # A pyramid in SubIFDs, over two planes.
    data = smooth((2, 1500, 1300), 'u2')
    path = root / 'subifd.tif'
    with tifffile.TiffWriter(path) as tif:
        tif.write(data, subifds=2, tile=(256, 256), photometric='minisblack')
        tif.write(data[:, ::2, ::2], subfiletype=1, tile=(256, 256), photometric='minisblack')
        tif.write(data[:, ::4, ::4], subfiletype=1, tile=(256, 256), photometric='minisblack')
    yield 'subifd', path, [data, data[:, ::2, ::2], data[:, ::4, ::4]]

    data = smooth((1400, 1600), 'u1')
    path = root / 'reduced_pages.tif'
    with tifffile.TiffWriter(path) as tif:
        for step in (1, 2, 4):
            tif.write(data[::step, ::step], tile=(256, 256), subfiletype=int(step > 1), metadata=None, photometric='minisblack')
    yield 'reduced_pages', path, [data, data[::2, ::2], data[::4, ::4]]


def zarr_cases(root):
    data = smooth((3, 600, 700), 'u2')

    def create(name, data, fmt, **kwargs):
        path = root / f'{name}.zarr'
        array = zarr.create_array(str(path), shape=data.shape, dtype=data.dtype, zarr_format=fmt, **kwargs)
        array[...] = data
        return name, path, data

    codecs = {
        'none': None,
        'zlib': numcodecs.Zlib(),
        'gzip': numcodecs.GZip(),
        'zstd': numcodecs.Zstd(),
        'lz4': numcodecs.LZ4(),
    }
    for inner in ('blosclz', 'lz4', 'lz4hc', 'zlib', 'zstd'):
        for mode, shuffle in (('noshuffle', 0), ('shuffle', 1), ('bitshuffle', 2)):
            codecs[f'blosc_{inner}_{mode}'] = numcodecs.Blosc(inner, 5, shuffle)
    for key, codec in codecs.items():
        yield create(f'v2_{key}', data, 2, chunks=(2, 256, 300), compressors=codec)
    for dtype in ('bool', 'i1', 'u4', 'i8', 'f2', 'f4', 'f8', '>u2', '>f4'):
        flat = smooth((90, 520), np.dtype(dtype).newbyteorder('=')).astype(dtype)
        yield create(f'v2_dtype_{dtype.replace(">", "be_")}', flat, 2, chunks=(64, 64))
        yield create(f'v2_bits_{dtype.replace(">", "be_")}', flat, 2, chunks=(33, 77), compressors=numcodecs.Blosc('lz4', 5, 2))
    yield create('v2_fortran', data, 2, chunks=(2, 256, 300), order='F')
    yield create('v2_nested', data, 2, chunks=(2, 256, 300), chunk_key_encoding={'name': 'v2', 'separator': '/'})
    rgb = smooth((400, 530, 3), 'u1')
    yield create('v2_rgb', rgb, 2, chunks=(128, 128, 3))
    yield create('v2_rgb_split', rgb, 2, chunks=(128, 128, 1))
    yield create('v2_rgb_two', rgb, 2, chunks=(128, 128, 2))
    noise = rng.integers(0, 65536, (300, 300), 'u2')
    yield create('v2_noise', noise, 2, chunks=(100, 300), compressors=numcodecs.Blosc('lz4', 5, 1))

    v3 = {
        'none': None,
        'gzip': zarr.codecs.GzipCodec(),
        'zstd': zarr.codecs.ZstdCodec(),
        'zstd_crc': [zarr.codecs.ZstdCodec(), zarr.codecs.Crc32cCodec()],
        'blosc': zarr.codecs.BloscCodec(cname='zstd', shuffle='shuffle'),
        'blosc_bits': zarr.codecs.BloscCodec(cname='lz4', shuffle='bitshuffle'),
    }
    for key, codec in v3.items():
        yield create(f'v3_{key}', data, 3, chunks=(1, 300, 300), compressors=codec)
        yield create(f'v3_shard_{key}', data, 3, chunks=(1, 100, 100), shards=(2, 400, 300), compressors=codec)
    yield create('v3_transpose', data, 3, chunks=(2, 256, 300), filters=[zarr.codecs.TransposeCodec(order=(2, 0, 1))])
    yield create('v3_big_endian', data, 3, chunks=(2, 256, 300), serializer=zarr.codecs.BytesCodec(endian='big'))

    # Chunks that were never written read as the fill value.
    for fmt in (2, 3):
        extra = {} if fmt == 2 else {'shards': (400, 400)}
        path = root / f'holes_v{fmt}.zarr'
        array = zarr.create_array(str(path), shape=(900, 700), chunks=(200, 200), dtype='i2', fill_value=-7, zarr_format=fmt, **extra)
        array[200:400, 200:400] = 5
        yield f'holes_v{fmt}', path, array[...]

    # OME-NGFF 0.4 with channels, and 0.5.
    big = smooth((2, 3, 1200, 1100), 'u2')
    for version, fmt in (('0.4', 2), ('0.5', 3)):
        path = root / f'ngff_{version}.zarr'
        group = zarr.create_group(str(path), zarr_format=fmt)
        levels = [big, big[..., ::2, ::2]]
        for i, level in enumerate(levels):
            group.create_array(str(i), shape=level.shape, dtype=level.dtype, chunks=(1, 1, 256, 256))[...] = level
        meta = {
            'multiscales': [{
                'version': version,
                'name': 'cells',
                'axes': [{'name': 'c', 'type': 'channel'}, {'name': 'z', 'type': 'space'}, {'name': 'y', 'type': 'space'}, {'name': 'x', 'type': 'space'}],
                'datasets': [
                    {'path': str(i), 'coordinateTransformations': [{'type': 'scale', 'scale': [1, 2.0, 0.5 * 2**i, 0.25 * 2**i]}]} for i in range(2)
                ],
            }],
            'omero': {'channels': [
                {'label': 'DAPI', 'color': '0000FF', 'window': {'start': 10, 'end': 5000}},
                {'label': 'GFP', 'color': '00FF00', 'active': False},
            ]},
        }
        group.attrs.update({'ome': meta} if version == '0.5' else meta)
        yield f'ngff_{version}', path, levels


def raster_cases(root):
    def save(name, data, **kwargs):
        path = root / name
        Image.fromarray(data).save(path, **kwargs)
        return name, path, np.asarray(Image.open(path))

    yield save('gray.png', smooth((520, 530), 'u1'))
    yield save('rgb.png', smooth((200, 300, 3), 'u1'))
    rgba = smooth((200, 300, 4), 'u1')
    yield save('rgba.png', rgba)
    yield save('gray16.png', smooth((520, 530), 'u2'))
    yield save('rgb.bmp', smooth((200, 300, 3), 'u1'))
    yield save('rgb.webp', smooth((200, 300, 3), 'u1'), lossless=True)
    path = root / 'gray.gif'
    gray = smooth((200, 300), 'u1')
    Image.fromarray(gray).save(path)
    yield 'gray.gif', path, np.asarray(Image.open(path).convert('L'))
    yield save('jpeg_photo.jpg', smooth((200, 300, 3), 'u1'), quality=90)


def wire(data):
    """The narrowing vein applies before sending."""
    data = data.astype(data.dtype.newbyteorder('='))
    if data.dtype.kind == 'b':
        return data.astype('u1')
    if data.dtype.str[1:] in ('u8', 'i8', 'f2', 'f8'):
        return data.astype('f4')
    return data


def halved(plane, rgb):
    """The 2 by 2 means, repeating the last row and column at odd edges."""
    pad = [(0, plane.shape[0] % 2), (0, plane.shape[1] % 2)] + [(0, 0)] * rgb
    p = np.pad(plane, pad, mode='edge')
    p = p.astype('f8')
    total = p[::2, ::2] + p[1::2, ::2] + p[::2, 1::2] + p[1::2, 1::2]
    if plane.dtype.kind == 'f':
        return (total / 4).astype('f4')
    return np.floor((total + 2) / 4).astype(plane.dtype)


class Server:
    def __init__(self, binary, path):
        self.process = subprocess.Popen([binary, 'show', str(path)], env=ENV, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.base = None
        for line in self.process.stdout:
            if found := re.search(r'(http://\S+)/\?token=(\w+)', line):
                self.base, self.token = found.groups()
            if 'Ctrl-C' in line:
                break
        if self.base is None:
            raise RuntimeError(self.process.stderr.read().strip())

    def get(self, path):
        request = urllib.request.Request(self.base + path, headers={'Authorization': f'Bearer {self.token}'})
        try:
            with urllib.request.urlopen(request, timeout=WAIT) as answer:
                return answer.read()
        except urllib.error.HTTPError as error:
            raise RuntimeError(f'{path}: {error.code} {error.read().decode()}') from None

    def plane(self, layer, level, index):
        meta = self.meta['layers'][layer]
        h, w = (meta['levels'][level][k] for k in 'hw')
        rgb = meta['comps'] > 1
        out = np.zeros((h, w, meta['comps']), meta['dtype'])
        rank = len(index) + 2
        for ty, tx in product(range(-(-h // TILE)), range(-(-w // TILE))):
            part = out[ty * TILE : (ty + 1) * TILE, tx * TILE : (tx + 1) * TILE]
            raw = self.get(f'/api/tile/{layer + 1}/{level}/{ty}/{tx}?c={rank - 2},{rank - 1}&i={",".join(map(str, (*index, 0, 0)))}')
            part[:] = np.frombuffer(raw, out.dtype).reshape(part.shape)
        return out if rgb else out[..., 0]

    def close(self):
        self.process.kill()
        self.process.wait()


DTYPES = {'U8': 'uint8', 'I8': 'int8', 'U16': 'uint16', 'I16': 'int16', 'U32': 'uint32', 'I32': 'int32', 'F32': 'float32'}


def read_scene(server):
    """The layers of the scene with the levels the viewer derives: halves until one tile is enough."""
    layers = []
    for layer in json.loads(server.get('/api/scene'))['scene']['layers']:
        raster = layer['raster']
        levels = [{'h': shape[-2], 'w': shape[-1], 'derived': False} for shape in raster['levels']]
        while max(levels[-1]['h'], levels[-1]['w']) > TILE:
            levels.append({'h': (levels[-1]['h'] + 1) // 2, 'w': (levels[-1]['w'] + 1) // 2, 'derived': True})
        layers.append({'dtype': DTYPES[raster['dtype']], 'comps': raster['comps'], 'lead': raster['levels'][0][:-2], 'levels': levels})
    return {'layers': layers}


def check_sides(server, full, rgb):
    """Every way to cut a stack, not only along its last two axes."""
    stack = full if rgb else full[..., None]
    rank = stack.ndim - 1
    for row, col in product(range(rank), range(rank)):
        if row == col or (row, col) == (rank - 2, rank - 1):
            continue
        at = [n // 2 for n in stack.shape[:-1]]
        cut = tuple(slice(None) if i in (row, col) else k for i, k in enumerate(at))
        want = stack[cut] if row < col else np.swapaxes(stack[cut], 0, 1)
        raw = server.get(f'/api/tile/1/0/0/0?c={row},{col}&i={",".join(map(str, at))}')
        want = want[:TILE, :TILE]
        assert np.array_equal(np.frombuffer(raw, want.dtype).reshape(want.shape), want), f'side view {row},{col}'


def check(binary, name, path, expect):
    levels = expect if isinstance(expect, list) else [expect]
    server = Server(binary, path)
    try:
        server.meta = read_scene(server)
        layers = server.meta['layers']
        rgb = layers[0]['comps'] > 1
        slack = 3 if 'jpeg' in name else 0
        data = [wire(np.squeeze(level)) for level in levels]
        split = len(layers) > 1
        if split:
            assert len(layers) == data[0].shape[0], 'one layer per channel'
        for number, layer in enumerate(layers):
            full = [d[number] if split else d for d in data]
            yx = full[0].ndim - 2 - rgb
            assert layer['dtype'] == full[0].dtype.name, f'{layer["dtype"]} != {full[0].dtype.name}'
            assert layer['lead'] == list(full[0].shape[:yx]), f'axes {layer["lead"]} != {full[0].shape[:yx]}'
            assert [not l['derived'] for l in layer['levels']].count(True) == len(full), 'number of stored levels'
            for index in np.ndindex(*full[0].shape[:yx]):
                previous = None
                for number_of_level, info in enumerate(layer['levels']):
                    if info['derived']:
                        want = halved(previous, rgb)
                    else:
                        want = full[number_of_level][index]
                    got = server.plane(number, number_of_level, index)
                    assert got.shape == want.shape, f'level {number_of_level}: {got.shape} != {want.shape}'
                    if slack or (want.dtype.kind == 'f' and info['derived']):
                        close = np.allclose(got.astype('f8'), want.astype('f8'), atol=slack or np.abs(previous).max() * 1e-6, rtol=1e-5)
                        assert close, f'level {number_of_level} at {index}: off by {np.abs(got.astype("f8") - want).max()}'
                    else:
                        assert np.array_equal(got, want), f'level {number_of_level} at {index}: {(got != want).mean():.1%} of samples differ'
                    previous = got
        if not slack:
            check_sides(server, data[0][0] if split else data[0], rgb)
    finally:
        server.close()


def main():
    binary = Path(sys.argv[1]).resolve()
    only = sys.argv[2] if len(sys.argv) > 2 else ''
    root = Path(tempfile.mkdtemp(prefix='vein-'))
    try:
        cases = [c for make in (tiff_cases, zarr_cases, raster_cases) for c in make(root) if only in c[0]]

        def run(case):
            try:
                check(binary, *case)
            except Exception as error:  # noqa: BLE001
                return f'{case[0]}: {error}'

        with ThreadPoolExecutor(3) as pool:
            failures = [f for f in pool.map(run, cases) if f]
    finally:
        shutil.rmtree(root)
    for failure in failures:
        print('FAIL', failure)
    print(f'{len(cases) - len(failures)} of {len(cases)} images match')
    return bool(failures)


if __name__ == '__main__':
    sys.exit(main())
