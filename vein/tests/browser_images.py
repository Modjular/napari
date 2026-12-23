"""Write the images tests/browser.mjs looks at: python tests/browser_images.py FOLDER"""

import sys
from pathlib import Path

import numpy as np
import tifffile
import zarr
from PIL import Image

root = Path(sys.argv[1])
root.mkdir(parents=True, exist_ok=True)

z, y, x = np.indices((5, 600, 800))
tifffile.imwrite(root / 'ramp.tif', (1000 * z + 10 * (x // 8) + y // 8).astype('u2'), photometric='minisblack')

rgb = np.zeros((600, 800, 3), 'u1')
rgb[:300, :400], rgb[:300, 400:], rgb[300:, :400], rgb[300:, 400:] = (250, 20, 20), (20, 250, 20), (20, 20, 250), (120, 120, 120)
Image.fromarray(rgb).save(root / 'rgb.png')

value = np.full((600, 800), 0.25, 'f4')
value[:, :400] = np.nan
value[0, 799], value[599, 799] = -1, 1.5
tifffile.imwrite(root / 'float.tif', value)

y, x = np.ogrid[:5000, :7000]
tifffile.imwrite(root / 'large.tif', ((7 * (y // 100) + 3 * (x // 100)) % 251).astype('u1'), tile=(256, 256), compression='zlib')

labels = np.zeros((5, 600, 800), 'i4')
labels[:, 100:200, 100:300] = 5
tifffile.imwrite(root / 'labels.tif', labels)

angle = np.linspace(0, 6, 40)
points = np.c_[np.arange(40) % 5, 300 + 200 * np.sin(angle), 400 + 200 * np.cos(angle)]
np.save(root / 'points.npy', points)
np.save(root / 'vectors.npy', np.stack([points[:, 1:], (points[:, 1:] - [300, 400]) / 5], 1))
outlines = (
    ('rectangle', [(50, 400), (50, 700), (150, 700), (150, 400)]),
    ('ellipse', [(200, 50), (200, 250), (400, 250), (400, 50)]),
    ('polygon', [(300, 400), (550, 500), (300, 600), (420, 500)]),
    ('path', [(500, 50), (420, 200), (580, 330)]),
)
rows = [f'{i},{kind},{k},{y},{x}' for i, (kind, corners) in enumerate(outlines) for k, (y, x) in enumerate(corners)]
(root / 'shapes.csv').write_text('\n'.join(['index,shape-type,vertex-index,axis-0,axis-1', *rows]))
rows = [f'{i},{t},{60 * i + 30 * (t % 2) + 40},{300 + t * 80}' for i in range(8) for t in range(5)]
(root / 'tracks.csv').write_text('\n'.join(['track_id,t,y,x', *rows]))
ring = [(400 + 200 * np.cos(a), 300 + 200 * np.sin(a)) for a in np.linspace(0, 2 * np.pi, 16, endpoint=False)]
rows = [f'v {x} {y} 0' for x, y in ring] + ['v 400 300 4'] + [f'f {i + 1} {(i + 1) % 16 + 1} 17' for i in range(16)]
(root / 'cone.obj').write_text('\n'.join(rows))

grid = np.indices((40, 120, 160))
volume = sum(4000 * np.exp(-sum((g - c) ** 2 for g, c in zip(grid, at)) / 200) for at in ((10, 40, 40), (30, 60, 110), (20, 90, 60)))
tifffile.imwrite(root / 'volume.tif', volume.astype('u2'), metadata={'axes': 'ZYX'})
np.save(root / 'dots.npy', np.array([[10, 40, 40], [30, 60, 110], [20, 90, 60], [0, 0, 0]]))

channels = np.zeros((2, 600, 800), 'u2')
channels[0, :, :400] = 1000
channels[1, :300, :] = 1000
group = zarr.create_group(str(root / 'channels.zarr'), zarr_format=2, overwrite=True)
group.create_array('0', shape=channels.shape, dtype='u2', chunks=(1, 256, 256))[...] = channels
group.attrs.update({
    'multiscales': [{
        'version': '0.4',
        'axes': [{'name': 'c', 'type': 'channel'}, {'name': 'y', 'type': 'space'}, {'name': 'x', 'type': 'space'}],
        'datasets': [{'path': '0', 'coordinateTransformations': [{'type': 'scale', 'scale': [1, 0.5, 0.5]}]}],
    }],
    'omero': {'channels': [{'label': name, 'color': color, 'window': {'start': 0, 'end': 1000}} for name, color in (('a', 'FF0000'), ('b', '00FF00'))]},
})
