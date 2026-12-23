# vein

A small [napari](https://napari.org) for remote machines, written in
[Blood](https://github.com/anomalyco/blood). Run it where the data is and look at it in the browser
where you are:

```bash
vein show myimage.tif
```

vein prints an address. Over SSH it also prints the `ssh -L` command that makes the address work on
your own computer. The remote machine needs no display, GPU or Python.

## How it works

- `vein` is one native program. It reads the file, cuts it into 512 pixel tiles and serves those over
  HTTP. Only the tiles and the resolution on screen are sent.
- The page runs the viewer: camera, sliders, layer settings and tile planning are Blood compiled to
  WebAssembly. Your browser's GPU draws the image through WebGL2, so contrast, gamma, colormap and
  blending change without asking the server for anything.
- vein listens on 127.0.0.1 unless told otherwise, and image data needs the token in the address.
  The connection is plain HTTP, so keep to an SSH tunnel on networks you do not trust.

## Install

With [Blood 0.0.19](https://github.com/anomalyco/blood) and its C compiler (clang 16 or newer):

```bash
./build.sh native
```

This gives `build/vein`, a single file for this machine and others whose glibc is as new. To run it on
older Linux systems too, build it on x86-64 Linux with

```bash
./build.sh portable
```

which links with the glibc of Ubuntu 20.04, downloaded into `build/`. The result needs glibc 2.25 or
newer and, like every x86-64 build, a CPU with AVX2.

`./build.sh` without an argument also rebuilds the page from `web/` and `core/`, which needs clang and wasm-ld 19 or newer
and Python 3.

## Use

```bash
vein show cells.tif                    # one image
vein show raw.zarr mask.tif            # several, stacked as layers
vein show stack.tif --channel-axis 1   # one colored layer per channel
vein info cells.ome.zarr               # what is in the file
```

| Action | Mouse | Key |
| --- | --- | --- |
| Pan, zoom | drag, wheel or pinch, double click | `+` `-` |
| Step through slices | shift and wheel, slider, play button | `←` `→` |
| Choose the slider the arrows move | | `Alt` `↑` `↓` |
| Fit contrast to this slice | auto | `C` |
| Show or hide the layer | eye | `V` |
| Fit everything in the window | reset view | `Home` |

The status bar shows the value under the pointer. `≈` marks a value from a reduced resolution level.

## What it reads

- **TIFF**: classic and BigTIFF, strips and tiles, 1 to 64 bit integers and floats; LZW, Deflate,
  PackBits, Zstandard and JPEG; both predictors; OME, ImageJ and tifffile axes; pyramids.
- **zarr**: v2 and v3 folders; Blosc, Zstandard, LZ4, gzip and zlib; sharding; OME-NGFF
  images with their channel colors (tested with 0.4 and 0.5).
- **PNG** (8 and 16 bit), **JPEG**, **GIF**, **BMP**, **WebP**.

Images without a pyramid get one computed as you look. The first overview of a large one reads the
whole plane, so it takes as long as decoding it.

## What it leaves out

Only 2D views of image layers. There is no 3D rendering, no other layer type, no axis reordering, no
HCS plate layout, no zarr filters, zip or remote stores, and nothing is written back. 64-bit data
is drawn as `float32`.

## Tests

```bash
blood test core cli
```

```bash
python tests/conformance.py build/vein
```

The second one needs `numpy tifffile imagecodecs zarr numcodecs pillow` and compares every tile with
what those libraries wrote. `tests/browser.mjs` checks real pixels in headless Chromium.
