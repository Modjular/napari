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
- The server draws, on its processor, flat views and volumes alike. It reads only the part of a file
  that is on screen, in the resolution on screen, and streams pictures: small JPEGs while something
  changes and an exact PNG once it rests. `vein look` saves that same PNG.
- The page keeps the wait out of sight. It moves and scales the last picture until the next one
  arrives, asks ahead for the slices you are about to reach and for a blurred view of the
  surroundings, and shows strokes of the brush right away. Changes of contrast and colors do wait for
  the server, for one round trip and the drawing.
- A picture has a quarter of a second to read files. What is not there by then is filled in from a
  coarser level, or left black, and follows with the next picture.
- The page and the server share the code of the scene and the viewer, written in Blood and compiled
  to WebAssembly for the browser.
- vein listens on 127.0.0.1 unless told otherwise, and everything but the empty page needs the token
  in the address. The connection is plain HTTP, so keep to an SSH tunnel on networks you do not trust.

The code is in three packages: `core` is the scene, the edits that change it and the viewer; `web` is
the page; `cli` reads files, draws and serves.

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
vein show cells.tif --labels mask.tif  # integers that name things, each in its own color
vein show cells.tif spots.csv cell.obj # positions and meshes on top
vein info cells.ome.zarr               # what is in the file
```

### For agents and scripts

While a viewer is open, other programs of the same user on that machine can look at it and change it:

```bash
vein look                                          # saves a PNG of the window and describes it
vein set --z 5 --colormap magma                    # moves a slider, recolors the selected layer
vein set --layer nuclei --contrast auto --zoom 200 # picks a layer first
vein set --view z,x                                # looks from the side
vein set --3d on --angles 20,30,0                  # turns the volume
vein save --layer mask fixed.npy                   # writes what was painted to a new file
```

`look` gives what the person sees: same slice, zoom, colors and window size, and the value under their
pointer. `set` changes their view as well. It takes the sliders by name and `layer`, `view`, `3d`,
`angles`, `rendering`, `zoom`, `center`, `contrast`, `colormap`, `opacity`, `gamma`, `blending`,
`interpolation`, `visible`, `kind`, `name`, and for marks and labels `size`, `width`, `edge`,
`filled`, `symbol`, `tail` and `label`. Without a browser both work the same, on a window of 1024 by 768. With several viewers open
they use the newest; `--session PORT` picks another.

### In the browser

| Action | Mouse | Key |
| --- | --- | --- |
| Pan, zoom | drag, wheel or pinch, double click | `+` `-` |
| See the volume in 3D | 3D button; drag turns, shift and drag moves | |
| Step through slices | shift and wheel, slider, play button | `←` `→` |
| Choose the slider the arrows move | | `Alt` `↑` `↓` |
| Fit contrast to this slice | auto | `C` |
| Show or hide the layer | eye | `V` |
| Remove the layer, or the marks selected in it | | `Delete` |
| Finish a path or polygon | double click | `Enter` |
| Stop using a tool | move | `Escape` |
| Take back a stroke of the brush, or redo it | undo | `Ctrl` `Z`, with `Shift` |
| Write a layer to a file | save | |
| Reorder or rename a layer | drag, or double click its name | |
| Look along another axis | roll axes | |
| Fit everything in the window | reset view | `Home` |

Selecting a layer of points, shapes or labels shows its tools: add, select and move, draw, paint,
erase, fill, pick. Painting never touches the files it came from; `save` and `vein save` write a new
one.

The status bar shows the value under the pointer, always from the full resolution.

## What it reads

- **TIFF**: classic and BigTIFF, strips and tiles, 1 to 64 bit integers and floats; LZW, Deflate,
  PackBits, Zstandard and JPEG; both predictors; OME, ImageJ and tifffile axes; pyramids.
- **zarr**: v2 and v3 folders; Blosc, Zstandard, LZ4, gzip and zlib; sharding; OME-NGFF
  images with their channel colors (tested with 0.4 and 0.5).
- **npy** arrays.
- **PNG** (8 and 16 bit), **JPEG**, **GIF**, **BMP**, **WebP**.
- **Positions**: napari's CSV files for points, shapes, vectors and tracks (`track_id,t,y,x`); npy
  arrays of points (N × D) and vectors (N × 2 × D).
- **Meshes**: OBJ and STL.

Labels are saved as npy, positions as CSV and meshes as OBJ, and vein opens all of them again. An
OME-NGFF image brings its `labels/` along.

Images without a pyramid get one computed as you look. The first overview of a large one reads the
whole plane, so it takes as long as decoding it.

## What it leaves out

Python plugins, HCS plates, and zarr filters, zip files and remote stores. 64-bit data is drawn as
`float32`. In 3D, color images are not shown and nothing can be drawn or painted, and volumes over
67 million voxels (less with several layers) are drawn from a lower resolution.

## Tests

```bash
blood test core cli
```

```bash
python tests/conformance.py build/vein
```

The second one needs `numpy tifffile imagecodecs zarr numcodecs pillow` and compares every tile with
what those libraries wrote. `tests/browser.mjs` checks real pixels in headless Chromium.
`tests/fuzz.py` opens damaged files and sends random edits, `tests/fuzz.mjs` feeds the browser's half
random gestures, and `SEEDS=1-20 node tests/browser.mjs build/vein FOLDER random` lets two browsers and an
agent do random things at once and compares what they see.
`tests/bench.py` times overviews and 3D frames of large generated images, for one build or against another.
