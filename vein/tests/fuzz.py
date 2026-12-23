"""Looks for crashes: python tests/fuzz.py FOLDER build/vein files|edits [--seed N] [--seconds N]

`files` damages images of every format and opens them. `edits` sends an open viewer random edits,
odd ones included, from several clients at once. Whatever happens, vein must stay up, answer with
a picture or a reason, and keep within its memory. Prints what broke and keeps the file.
"""

import argparse
import json
import random
import re
import shutil
import subprocess
import sys
import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import conformance

MEMORY = 2400  # MB: the default cache and the volumes of the 3D view, with some room
ODD = [0, 1, -1, 2, 3, 7, 0.5, -0.0, 5e-324, 1e-300, 1e300, -1e300, 1.7e308, 65535, 65536, 2**31, 2**32, 2**53, 2**63 - 1, 2**64 - 1]


def peak(server):
    """The most memory it ever used, in MB."""
    return int(re.search(r'VmHWM:\s+(\d+)', Path(f'/proc/{server.process.pid}/status').read_text())[1]) // 1024


def check(server, call):
    """What is wrong with the answer to one request, if anything."""
    try:
        call()
    except TimeoutError:
        return 'no answer'
    except Exception as error:
        if server.process.poll() is None and any(f'{kind} {status}' in str(error) for kind in (':', 'Error') for status in (410, 422)):
            return None
        time.sleep(0.2)
        if server.process.poll() is not None:
            return f'died with {server.process.returncode}: {server.process.stderr.read()[-600:]}'
        return str(error)


def shot(server, coarse=True):
    camera = {'home': True, 'center': [], 'zoom': 1, 'angles': [20, 30, 10]}
    server.post('/api/shot', {'id': 1, 'canvas': {'wide': 300, 'high': 200, 'ratio': 1}, 'camera': camera, 'coarse': coarse})


# ── Damaged files ───────────────────────────────────────────────────────────────────────────


def bytes_changed(r, data):
    data = bytearray(data)
    for _ in range(r.choice([1, 3, 10, 40])):
        if not data:
            break
        reach = min(len(data), r.choice([64, 600, len(data)]))
        at = r.randrange(reach)
        data[at if r.random() < 0.6 else -1 - at] = r.choice([0, 1, 255, 127, 128, r.randrange(256)])
    return data[: r.randrange(len(data) + 1)] if r.random() < 0.2 else data


def text_changed(r, text):
    """Swaps one number, word or bracket for something unexpected."""
    words = list(re.finditer(r'-?\d+(\.\d+)?|null|"[^"]*"|[\[\]\n,]', text))
    if not words:
        return text
    at = r.choice(words)
    new = r.choice(['0', '1', '-1', '3', '1000000', '99999999999', str(2**64 - 1), '1e999', 'nan', 'null', '"x"', '[]', '{}', '1.5', '', '\n'])
    return text[: at.start()] + new + text[at.end() :]


def damage(r, path):
    files = [path] if path.is_file() else [p for p in path.rglob('*') if p.is_file()]
    metas = [p for p in files if p.suffix in ('.json', '.csv', '.obj') or p.name.startswith('.z')]
    for _ in range(r.choice([1, 1, 2, 4])):
        if metas and (len(metas) == len(files) or r.random() < 0.6):
            p = r.choice(metas)
            p.write_text(text_changed(r, p.read_text()))
        else:
            p = r.choice([p for p in files if p not in metas])
            p.write_bytes(bytes_changed(r, p.read_bytes()))


def forget(path):
    shutil.rmtree(path) if path.is_dir() else path.unlink(missing_ok=True)


def open_damaged(binary, folder, sources, seed):
    r = random.Random(seed)
    source = r.choice(sources)
    path = folder / f'{seed}{source.suffix}'
    forget(path)
    shutil.copytree(source, path) if source.is_dir() else shutil.copy(source, path)
    damage(r, path)
    kept = lambda what: (f'{path} (from {source.name})', what)
    try:
        server = conformance.Server(binary, path)
    except RuntimeError as error:
        if not str(error).startswith('vein: '):
            return kept(f'did not open: {error}')
        forget(path)
        return 'refused', None
    try:
        scene = json.loads(server.get('/api/scene'))['scene']
        calls = [lambda: server.get('/api/look'), lambda: server.post(f'/api/contrast/{scene["layers"][0]["id"]}?slice=1', None)]
        # One layer per image, in the order of the scene; other kinds of layers have no tiles.
        rasters = [l['id'] for l in scene['layers'] if l['raster']]
        for n, layer in zip(rasters, conformance.read_scene(server)['layers'] if len(rasters) == len(scene['layers']) else []):
            lead = [d - 1 for d in layer['lead']] + [0, 0]
            for at, level in enumerate(layer['levels']):
                rows, cols = (-(-level[k] // conformance.TILE) for k in 'hw')
                for ty, tx in {(0, 0), (rows - 1, cols - 1)}:
                    tile = f'/api/tile/{n}/{at}/{ty}/{tx}?c={len(lead) - 2},{len(lead) - 1}&i={",".join(map(str, lead))}'
                    calls.append(lambda tile=tile: server.get(tile))
        calls += [lambda: server.post('/api/edit', {'client': 'a', 'edits': [{'Solid': {'on': True}}]}), lambda: shot(server), lambda: shot(server, coarse=False)]
        for call in calls:
            if wrong := check(server, call):
                return kept(wrong)
        if peak(server) > MEMORY:
            return kept(f'{peak(server)} MB')
    finally:
        server.close()
    forget(path)
    return 'opened', None


def files(binary, folder, seed, seconds):
    made = folder / 'sources'
    if not made.exists():
        made.mkdir()
        for cases in (conformance.tiff_cases, conformance.raster_cases, conformance.zarr_cases):
            list(cases(made))
        subprocess.run([sys.executable, Path(__file__).with_name('browser_images.py'), made / 'more'], check=True)
        (made / 'more' / 'large.tif').unlink()
        for path in (made / 'more').iterdir():
            path.rename(made / path.name)
    # Damaged pixels in a plain file say little, so the many plain files count less.
    sources = sorted(p for p in made.iterdir() if p.name != 'more')
    tally, end, start = Counter(), time.time() + seconds, seed * 1_000_000
    with ThreadPoolExecutor(3) as pool:
        while time.time() < end and sum(v for k, v in tally.items() if k == 'broken') < 12:
            for name, wrong in pool.map(lambda n: open_damaged(binary, folder, sources, n), range(start, start + 30)):
                tally['broken' if wrong else name] += 1
                if wrong:
                    print(f'{name}\n    {wrong}', flush=True)
            start += 30
    return tally


# ── Random edits ────────────────────────────────────────────────────────────────────────────


def any_number(r):
    return r.choice(ODD) if r.random() < 0.4 else r.uniform(-50, 900)


def any_count(r, usual):
    return abs(int(r.choice(ODD[-9:]))) if r.random() < 0.15 else r.randrange(usual)


def any_setting(r):
    x, on, rgb = any_number(r), r.random() < 0.7, r.randrange(1 << 24)
    pick = lambda *names: {'name': r.choice([*names, 'nonsense'])}
    return r.choice([
        {'Name': {'text': r.choice(['a', '', 'ü' * 30, 'x' * 5000, '<b>', 'two\nlines', '\0'])}},
        {'Visible': {'on': on}},
        {'Opacity': {'x': x}},
        {'Blending': pick('additive', 'opaque', 'minimum', 'translucent')},
        {'Gamma': {'x': x}},
        {'Limits': {'lo': x, 'hi': any_number(r)}},
        {'Range': {'lo': x, 'hi': any_number(r)}},
        {'Colormap': pick('magma', 'gray', 'turbo', 'red')},
        {'Tint': {'rgb': rgb}},
        {'Linear': {'on': on}},
        {'Size': {'x': x}},
        {'Width': {'x': x}},
        {'Edge': {'rgb': rgb}},
        {'Filled': {'on': on}},
        {'Symbol': pick('disc', 'square', 'cross', 'ring')},
        {'Tail': {'n': any_count(r, 9)}},
        {'Label': {'n': any_count(r, 300)}},
        {'Kind': {'kind': r.choice(['Image', 'Labels', 'Points', 'Surface'])}},
        {'Rendering': pick('mip', 'iso', 'translucent')},
    ])


def any_edit(r, scene):
    layers = scene['layers']
    one = r.choice(layers) if layers else {'id': 1}
    layer = any_count(r, 12) if r.random() < 0.1 else one['id']
    rank = r.choice([2, 3, 3, 3, 4])
    spot = lambda n=rank: [any_number(r) for _ in range(n)]
    items = lambda: [any_count(r, 30) for _ in range(r.randrange(4))]
    order = r.sample(range(rank), rank) if r.random() < 0.8 else [any_count(r, 4) for _ in range(rank)]
    row, col = r.choice([(1, 2), (1, 2), (0, 2), (2, 1), (any_count(r, 4), any_count(r, 4))])
    camera = {'home': r.random() < 0.2, 'center': spot(), 'zoom': any_number(r), 'angles': spot(3)}
    stroke = {'row': row, 'col': col, 'at': [any_count(r, 5) for _ in range(rank)], 'path': spot(2 * r.randrange(1, 5) + (r.random() < 0.05)), 'radius': any_number(r), 'value': any_count(r, 300), 'first': r.random() < 0.6}
    choices = [
        {'Camera': {'camera': camera}},
        {'Canvas': {'canvas': {'wide': r.choice([300, 700, any_number(r)]), 'high': r.choice([200, 500, any_number(r)]), 'ratio': r.choice([1, 2, any_number(r)])}}},
        {'Pointer': {'at': spot()}},
        {'Axis': {'axis': any_count(r, 4), 'at': any_count(r, 6)}},
        {'Focus': {'axis': any_count(r, 4)}},
        {'Order': {'order': order}},
        {'Solid': {'on': r.random() < 0.3}},
        {'Select': {'layer': layer}},
        {'Move': {'layer': layer, 'to': any_count(r, 8)}},
        {'Draw': {'layer': layer, 'form': r.choice(['Dot', 'Line', 'Vector', 'Path', 'Polygon', 'Rectangle', 'Ellipse']), 'at': spot(rank * r.randrange(1, 6))}},
        {'Erase': {'layer': layer, 'items': items()}},
        {'Shift': {'layer': layer, 'items': items(), 'by': spot()}},
        {'Choose': {'layer': layer, 'items': items()}},
        {'Fill': {'layer': layer, 'row': row, 'col': col, 'at': stroke['at'], 'y': any_count(r, 600), 'x': any_count(r, 800), 'value': any_count(r, 300)}},
        {'Undo': {'layer': layer}},
        {'Redo': {'layer': layer}},
    ]
    if len(layers) < 14 and layers:
        choices.append({'Insert': {'layer': one}})
    if len(layers) > 5:
        choices.append({'Remove': {'layer': layer}})
    return r.choice([*choices, {'Paint': {'layer': layer, 'stroke': stroke}}, *[{'Set': {'layer': layer, 'to': any_setting(r)}} for _ in range(6)]])


def edits(binary, folder, seed, seconds):
    subprocess.run([sys.executable, Path(__file__).with_name('browser_images.py'), folder / 'images'], check=True)
    names = ['ramp.tif', 'labels.tif', 'points.npy', 'shapes.csv', 'vectors.npy', 'tracks.csv', 'cone.obj', 'float.tif']
    tally, end = Counter(), time.time() + seconds
    while time.time() < end and tally['broken'] < 6:
        r = random.Random(seed)
        server = conformance.Server(binary, [folder / 'images' / n for n in r.sample(names, 4)])
        log, lock, wrong = [], threading.Lock(), []

        def client(name, r=r, server=server, log=log, wrong=wrong, lock=lock):
            mine = random.Random(f'{seed}{name}')
            for _ in range(60):
                if wrong or time.time() > end + 5:
                    return
                scene = json.loads(server.get('/api/scene'))['scene']
                batch = [any_edit(mine, scene) for _ in range(mine.choice([1, 1, 3]))]
                with lock:
                    log.extend(batch)
                found = check(server, lambda: server.post('/api/edit', {'client': name, 'edits': batch}))
                if mine.random() < 0.3:
                    found = found or check(server, lambda: server.get('/api/look'))
                if mine.random() < 0.1:
                    found = found or check(server, lambda: shot(server))
                if found:
                    wrong.append(found)
                tally['edits'] += len(batch)

        def guarded(name):
            try:
                client(name)
            except Exception as error:
                time.sleep(0.2)
                wrong.append(f'{error!r}, exit {server.process.poll()}')

        threads = [threading.Thread(target=guarded, args=(n,)) for n in 'abc']
        [t.start() for t in threads]
        [t.join() for t in threads]
        if server.process.poll() is None and peak(server) > MEMORY:
            wrong.append(f'{peak(server)} MB')
        server.close()
        if wrong:
            tally['broken'] += 1
            (folder / f'edits-{seed}.json').write_text('\n'.join(map(json.dumps, log)))
            print(f'{folder}/edits-{seed}.json\n    {wrong[0]}\n    last: {json.dumps(log[-1])[:300]}', flush=True)
        tally['sessions'] += 1
        seed += 1
    return tally


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('folder', type=Path)
    parser.add_argument('binary')
    parser.add_argument('what', choices=['files', 'edits'])
    parser.add_argument('--seed', type=int, default=1)
    parser.add_argument('--seconds', type=int, default=45)
    given = parser.parse_args()
    given.folder.mkdir(parents=True, exist_ok=True)
    conformance.WAIT = 20
    tally = {'files': files, 'edits': edits}[given.what](given.binary, given.folder, given.seed, given.seconds)
    print(dict(tally))
    sys.exit(bool(tally['broken']))
