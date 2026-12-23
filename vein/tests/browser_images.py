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
