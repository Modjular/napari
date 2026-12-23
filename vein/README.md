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

- `vein show` is one native program that owns the *scene*: layers, sliders, camera, colors. Every
  browser follows it, so two people with the same address see the same thing, and a change by one
  shows for both. Commands on the remote machine work on that scene too, see below.
- The page draws. It fetches 512 pixel tiles, only those on screen and in the resolution on screen,
  and your browser's GPU turns them into the picture, so panning, contrast and colors stay smooth
  over a slow connection.
- The page and the server run the same viewer, written in Blood: compiled to WebAssembly in the
  browser, and natively for `vein look`, which draws the same picture in software.
- vein listens on 127.0.0.1 unless told otherwise, and everything but the empty page needs the token
  in the address. The connection is plain HTTP, so keep to an SSH tunnel on networks you do not trust.

The code is in three packages: `core` is the scene, the edits that change it and the viewer; `web` is
the page; `cli` reads files, serves them and paints for `look`.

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

### For agents and scripts

While a viewer is open, other programs of the same user on that machine can look at it and change it:

```bash
vein look                                          # saves a PNG of the window and describes it
vein set --z 5 --colormap magma                    # moves a slider, recolors the selected layer
vein set --layer nuclei --contrast auto --zoom 200 # picks a layer first
vein set --view z,x                                # looks from the side
```

`look` gives what the person sees: same slice, zoom, colors and window size, and the value under their
pointer. `set` changes their view as well. It takes the sliders by name and `layer`, `view`, `zoom`,
`center`, `contrast`, `colormap`, `opacity`, `gamma`, `blending`, `interpolation`, `visible` and
`name`. Without a browser both work the same, on a window of 1024 by 768. With several viewers open
they use the newest; `--session PORT` picks another.

### In the browser

| Action | Mouse | Key |
| --- | --- | --- |
| Pan, zoom | drag, wheel or pinch, double click | `+` `-` |
| Step through slices | shift and wheel, slider, play button | `←` `→` |
| Choose the slider the arrows move | | `Alt` `↑` `↓` |
| Fit contrast to this slice | auto | `C` |
| Show or hide the layer | eye | `V` |
| Remove the layer | | `Delete` |
| Reorder or rename a layer | drag, or double click its name | |
| Look along another axis | roll axes | |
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

Only 2D views of image layers. There is no 3D rendering, no other layer type, no HCS plate layout, no zarr filters, zip or remote stores, and nothing is written back. 64-bit data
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
