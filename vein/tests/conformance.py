"""Compare what vein serves with what the reference Python libraries wrote.

Writes images with tifffile, zarr and pillow into a scratch folder, serves them with the real
binary and checks every full resolution tile, plus the computed overview levels.

    pip install numpy tifffile imagecodecs zarr numcodecs pillow
    python tests/conformance.py build/vein
"""

import io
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
    if data.dtype.str[1:] in ('f2', 'f8'):
        return data.astype('f4')
    if names_things(data):
        return data.astype('u4')
    return data


def names_things(data):
    """napari's guess which images are labels."""
    return data.dtype.kind in 'iu' and data.dtype.itemsize >= 4


def halved(plane, rgb):
    """The 2 by 2 means, repeating the last row and column at odd edges; labels are picked."""
    if names_things(plane):
        return plane[::2, ::2]
    pad = [(0, plane.shape[0] % 2), (0, plane.shape[1] % 2)] + [(0, 0)] * rgb
    p = np.pad(plane, pad, mode='edge')
    p = p.astype('f8')
    total = p[::2, ::2] + p[1::2, ::2] + p[::2, 1::2] + p[1::2, 1::2]
    if plane.dtype.kind == 'f':
        return (total / 4).astype('f4')
    return np.floor((total + 2) / 4).astype(plane.dtype)


class Server:
    def __init__(self, binary, path):
        self.process = subprocess.Popen([binary, 'show', *map(str, path if isinstance(path, list) else [path])], env=ENV, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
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

    def post(self, path, body):
        headers = {'Authorization': f'Bearer {self.token}', 'Content-Type': 'application/json'}
        with urllib.request.urlopen(urllib.request.Request(self.base + path, json.dumps(body).encode(), headers), timeout=WAIT) as answer:
            return answer.read()

    def shot(self, high, wide, camera, rough=False):
        """The picture a window of this size gets, as a file."""
        view = {'canvas': {'wide': wide, 'high': high, 'ratio': 1}, 'camera': camera, 'at': []}
        return self.post('/api/shot', {'client': 'test', 'id': 1, 'view': view, 'rough': rough, 'n': 0, 'edits': []})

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
        dtype = 'uint32' if layer['kind'] == 'Labels' else DTYPES[raster['dtype']]
        layers.append({'dtype': dtype, 'comps': raster['comps'], 'lead': raster['levels'][0][:-2], 'levels': levels})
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


def numpy_cases(root):
    for name, data in (
        ('u2', smooth((3, 600, 700), 'u2')), ('be_f8', smooth((300, 520), 'f8').astype('>f8')), ('i8', smooth((2, 90, 80), 'i8')),
        ('rgb', smooth((200, 300, 3), 'u1')),
    ):
        path = root / f'numpy_{name}.npy'
        np.save(path, data)
        yield f'numpy_{name}', path, data


def saved(server, layer=''):
    """The file `vein save` writes."""
    parts = []
    while not parts or parts[-1]:
        parts.append(server.get(f'/api/save/{len(parts)}?layer={layer}'))
    return b''.join(parts)


def brush(shape, path, radius):
    """The pixels whose middle is within `radius` of a line."""
    y, x = np.indices(shape)
    (y0, x0), (y1, x1) = path[0], path[-1]
    dy, dx = y1 - y0, x1 - x0
    long = dy * dy + dx * dx
    t = np.clip(((y - y0) * dy + (x - x0) * dx) / long, 0, 1) if long else 0
    return (y - y0 - t * dy) ** 2 + (x - x0 - t * dx) ** 2 <= radius * radius


def flood(plane, y, x, value):
    """Fills like a paint bucket, by growing until nothing changes."""
    same = plane == plane[y, x]
    done = np.zeros_like(same)
    done[y, x] = True
    while True:
        grown = done.copy()
        grown[1:] |= done[:-1]
        grown[:-1] |= done[1:]
        grown[:, 1:] |= done[:, :-1]
        grown[:, :-1] |= done[:, 1:]
        grown &= same
        if np.array_equal(grown, done):
            break
        done = grown
    plane[done] = value


def check_painting(binary, root):
    """Paints, fills, takes back and saves, and does the same with numpy."""
    want = np.zeros((5, 700, 600), 'i8')
    want[1:4, 100:400, 50:300] = 7
    path = root / 'painted.npy'
    np.save(path, want)
    server = Server(binary, path)
    try:
        want = want.astype('u4')
        history = [want.copy()]

        def edit(**one):
            server.post('/api/edit', {'client': 'test', 'edits': [one]})

        for step in range(14):
            row, col = [(1, 2), (1, 2), (0, 2), (2, 1)][step % 4]
            at = [int(rng.integers(n)) for n in want.shape]
            cut = tuple(slice(None) if i in (row, col) else k for i, k in enumerate(at))
            plane = want[cut] if row < col else want[cut].T
            value = int(rng.integers(1, 2**32 - 2))
            if step % 5 == 4:
                y, x = (int(rng.integers(n)) for n in plane.shape)
                edit(Fill={'layer': 1, 'row': row, 'col': col, 'at': at, 'y': y, 'x': x, 'value': value})
                flood(plane, y, x, value)
            else:
                ends = [[float(rng.uniform(-20, n + 20)) for n in plane.shape] for _ in range(1 + step % 2)]
                radius = float(rng.uniform(0.6, 40))
                path_ = [v for p in ends for v in p]
                edit(Paint={'layer': 1, 'stroke': {'row': row, 'col': col, 'at': at, 'path': path_, 'radius': radius, 'value': value, 'first': True}})
                plane[brush(plane.shape, ends, radius)] = value
            history.append(want.copy())
        for step, back in (('Undo', 13), ('Undo', 12), ('Redo', 13)):
            edit(**{step: {'layer': 1}})
            want = history[back]
            got = np.load(io.BytesIO(saved(server)))
            assert got.dtype == 'u4' and np.array_equal(got, want), f'step {back}: {(got != want).sum()} labels differ'
        server.meta = read_scene(server)
        assert np.array_equal(server.plane(0, 1, (2,)), want[2, ::2, ::2]), 'overview of paint'
        assert np.array_equal(np.load(path), history[0]), 'the file itself never changes'
    finally:
        server.close()


def check_positions(binary, root):
    """Opens files of positions, saves them again and compares the numbers."""
    points = np.c_[np.arange(20) % 4, rng.uniform(0, 90, (20, 2))]
    np.save(root / 'points.npy', points)
    vectors = rng.normal(0, 30, (15, 2, 3))
    np.save(root / 'vectors.npy', vectors)
    shapes = 'index,shape-type,vertex-index,axis-0,axis-1\n' + ''.join(
        f'{i},{kind},{k},{y},{x}\n'
        for i, (kind, n) in enumerate((('polygon', 6), ('rectangle', 4), ('ellipse', 4), ('line', 2), ('path', 3)))
        for k, (y, x) in enumerate(rng.uniform(0, 50, (n, 2)))
    )
    (root / 'shapes.csv').write_text(shapes)
    tracks = 'track_id,t,y,x\n' + ''.join(f'{i},{t},{i * 3.5},{t * 2.25}\n' for i in range(4) for t in range(5))
    (root / 'tracks.csv').write_text(tracks)
    (root / 'mesh.obj').write_text('v 1 2 3\nv 4 5 6.5\nv 7 8 10\nv 0 0 0\nf 1 2 3 4\n')

    def numbers(text):
        return np.array([[float(c) for c in line.split(',') if re.match(r'^-?[\d.]', c)] for line in text.strip().split('\n')[1:]])

    def reopen(name, second):
        """Saves what `name` opens as, and what that file opens as."""
        for file in (root / name, second):
            server = Server(binary, file)
            try:
                text = saved(server).decode()
            finally:
                server.close()
            second.write_text(text)
        return text

    got = numbers(reopen('points.npy', root / 'a.csv'))
    assert np.array_equal(got[:, 1:], points), 'points'
    got = numbers(reopen('vectors.npy', root / 'b.csv'))
    assert np.allclose(got[:, 1:], vectors.reshape(15, 6), atol=1e-9), 'vectors'
    assert reopen('shapes.csv', root / 'c.csv') == shapes, 'shapes'
    assert np.array_equal(numbers(reopen('tracks.csv', root / 'd.csv')), numbers(tracks)), 'tracks'
    mesh = reopen('mesh.obj', root / 'e.obj')
    assert mesh.split() == 'v 1.0 2.0 3.0 v 4.0 5.0 6.5 v 7.0 8.0 10.0 v 0.0 0.0 0.0 f 1 2 3 f 1 3 4'.split(), 'mesh'


def rays(volume, scale, angles, zoom, size, pick):
    """Samples along the ray through every pixel, nearest first, for a camera on the middle of `volume`."""
    a, b, c = np.radians(angles)
    turn = np.eye(3)
    # Around the columns, then the rows, then the line of sight; axes are depth, rows, columns.
    for angle, i, k in ((a, 0, 1), (b, 0, 2), (c, 1, 2)):
        one = np.eye(3)
        one[[i, i, k, k], [i, k, i, k]] = np.cos(angle), -np.sin(angle), np.sin(angle), np.cos(angle)
        turn = one @ turn
    shape = np.array(volume.shape)
    scale = np.array(scale, 'f8')
    y, x = ((np.arange(n) + 0.5 - n / 2) / zoom for n in size)
    reach = np.linalg.norm(shape * scale) / 2
    for z in np.arange(-reach, reach, 0.3):
        screen = np.stack(np.broadcast_arrays(z, y[:, None], x[None]), -1)
        at = (screen @ turn) / scale + (shape - 1) / 2
        inside = ((at >= -0.5) & (at < shape - 0.5)).all(-1)
        at = np.clip(at, 0, shape - 1)
        if pick:
            near = np.floor(at + 0.5).astype(int)
            yield np.where(inside, volume[tuple(np.moveaxis(near, -1, 0))], 0)
            continue
        low = np.minimum(at.astype(int), np.maximum(shape - 2, 0))
        part = at - low
        value = 0
        for corner in product((0, 1), repeat=3):
            weight = np.prod(np.where(corner, part, 1 - part), -1)
            value = value + weight * volume[tuple(np.moveaxis(np.minimum(low + corner, shape - 1), -1, 0))]
        yield np.where(inside, value, -np.inf)


def check_volumes(binary, root):
    """Compares the 3D view with rays followed in numpy."""
    grid = np.indices((24, 70, 90)).astype('f8')
    solid = sum(
        height * np.exp(-sum(((g - c) * s) ** 2 for g, c, s in zip(grid, center, (3, 1, 1))) / (2 * width**2))
        for center, width, height in (((8, 20, 30), 11, 3000), ((16, 50, 60), 9, 2000), ((12, 40, 15), 8, 2500), ((5, 60, 85), 9, 2800))
    )
    things = np.where(solid > 800, 1 + (grid[2] // 30), 0)
    size = (75, 100)
    for name, data, limits in (('u2', solid.astype('u2'), (200, 3000)), ('f4', (solid / 1000 - 5).astype('f4'), (-4.8, -2)), ('i4', things.astype('i4'), None)):
        path = root / f'volume_{name}.zarr'
        group = zarr.create_group(str(path), zarr_format=2)
        group.create_array('0', shape=data.shape, dtype=data.dtype, chunks=(8, 64, 64))[...] = data
        group.attrs.update({'multiscales': [{
            'version': '0.4', 'axes': [{'name': n, 'type': 'space'} for n in 'zyx'],
            'datasets': [{'path': '0', 'coordinateTransformations': [{'type': 'scale', 'scale': [3, 1, 1]}]}],
        }]})
        server = Server(binary, path)
        try:
            def change(*words):
                subprocess.run([binary, 'set', '--session', server.base.rsplit(':', 1)[1], *words], env=ENV, check=True, capture_output=True, text=True)

            change('--3d', 'on')
            change(*(('--kind', 'labels') if limits is None else ('--contrast', f'{limits[0]},{limits[1]}')))
            for angles, zoom in (((0, 0, 0), 0.73), ((25, 40, 15), 0.73), ((-100, 10, 170), 1.3), ((30, -65, 5), 0.4)):
                def view():
                    camera = {'home': False, 'center': [34.5, 34.5, 44.5], 'zoom': zoom, 'angles': angles}
                    raw = server.shot(*size, camera)
                    return np.asarray(Image.open(io.BytesIO(raw)).convert('RGB')).astype(int)

                got = view()
                if limits is None:
                    want = np.zeros(size)
                    for sample in rays(data, (3, 1, 1), angles, zoom, size, True):
                        want = np.where(want == 0, sample, want)
                    assert ((got.max(-1) > 0) != (want > 0)).mean() < 0.01, f'labels: outline at {angles}'
                    hue = got / np.maximum(got.max(-1), 1)[..., None]
                    colors = [np.median(hue[(want == n) & (got.max(-1) > 0)], 0) for n in (1, 2, 3)]
                    best = 1 + np.argmin([abs(hue - c).sum(-1) for c in colors], 0)
                    assert (best != want)[(want > 0) & (got.max(-1) > 0)].mean() < 0.03, f'labels: colors at {angles}'
                    continue
                want = np.maximum.reduce(list(rays(data, (3, 1, 1), angles, zoom, size, False)))
                gray = np.clip((want - limits[0]) / (limits[1] - limits[0]), 0, 1) * 255
                off = abs(got[..., 0] - gray)
                assert (off > 6).mean() < 0.005, f'{name}: {(off > 6).mean():.2%} differ at {angles}, by up to {off.max():.0f}'
                change('--rendering', 'iso')
                assert ((view().max(-1) > 0) != (want > sum(limits) / 2)).mean() < 0.005, f'{name}: surface at {angles}'
                change('--rendering', 'mip')
        finally:
            server.close()


def check_extremes(binary, root):
    """Opens images too long or too large to read in full."""

    def opened(name, shape):
        path = root / f'{name}.zarr'
        array = zarr.create_array(str(path), shape=shape, dtype='u2', chunks=(2, 60, 70)[-len(shape):], zarr_format=2, fill_value=40000)
        array[tuple(slice(0, 40) for _ in shape)] = 50000
        return Server(binary, path)

    server = opened('long', (2_000_000, 60, 70))
    try:
        server.post('/api/edit', {'client': 'a', 'edits': [{'Solid': {'on': True}}, {'Set': {'layer': 1, 'to': {'Limits': {'lo': 0, 'hi': 50000}}}}]})
        camera = {'home': False, 'center': [1e6, 30, 35], 'zoom': 1, 'angles': [0, 0, 0]}
        raw = server.shot(40, 50, camera, rough=True)
        assert np.asarray(Image.open(io.BytesIO(raw)).convert('L')).min() > 180, 'a long stack in 3D is dark'
    finally:
        server.close()
    server = opened('wide', (600, 10**11))
    try:
        assert np.frombuffer(server.get('/api/tile/1/0/0/9?c=0,1&i=0,0'), 'u2').max() == 40000
        try:
            server.get('/api/tile/1/27/0/0?c=0,1&i=0,0')
        except RuntimeError as error:
            assert 'too large for an overview' in str(error), error
        else:
            raise AssertionError('made an overview of 60 trillion pixels')
        server.shot(200, 300, {'home': True, 'center': [], 'zoom': 1, 'angles': [0, 0, 0]})
        peak = int(re.search(r'VmHWM:\s+(\d+)', Path(f'/proc/{server.process.pid}/status').read_text())[1]) // 1024
        assert peak < 500, f'a picture of it took {peak} MB'
    finally:
        server.close()


def main():
    binary = Path(sys.argv[1]).resolve()
    only = sys.argv[2] if len(sys.argv) > 2 else ''
    root = Path(tempfile.mkdtemp(prefix='vein-'))
    try:
        cases = [c for make in (tiff_cases, zarr_cases, raster_cases, numpy_cases) for c in make(root) if only in c[0]]
        extra = [f for f in (check_painting, check_positions, check_volumes, check_extremes) if only in f.__name__]

        def run(case):
            try:
                if callable(case):
                    case(binary, root)
                else:
                    check(binary, *case)
            except Exception as error:  # noqa: BLE001
                return f'{case.__name__ if callable(case) else case[0]}: {error}'

        with ThreadPoolExecutor(3) as pool:
            failures = [f for f in pool.map(run, cases + extra) if f]
    finally:
        shutil.rmtree(root)
    for failure in failures:
        print('FAIL', failure)
    total = len(cases) + len(extra)
    print(f'{total - len(failures)} of {total} checks pass')
    return bool(failures)


if __name__ == '__main__':
    sys.exit(main())
