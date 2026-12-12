# Icon assets

Source files for task_keeper's icons. These are **design sources**, not served by the app: nothing here is bundled into the client build. To ship an icon, export the size you need and put it in `client/public/` (where `icon.svg` already lives).

```text
assets/icons/
├── source/       Flat vector sources (t-glyph.svg is the 't' outline from client/public/icon.svg)
├── blender/      Scripts that build and render 3D icons, plus pinned requirements
└── renders/      Rendered PNGs, named <style>-<size>.png (transparent background)
```

## Rendering the 3D icons

The scripts use Blender's Python module (`bpy`) on the CPU (Cycles), so no GPU or display is needed. A 1024 px render takes about 40 seconds on 4 cores.

```bash
python3 -m venv .venv-blender
.venv-blender/bin/pip install -r assets/icons/blender/requirements.txt
.venv-blender/bin/python assets/icons/blender/gold-rim.py
```

`bpy` is large (several hundred MB), so keep the virtual environment out of Git (`.venv-blender/` is ignored). Each script takes optional arguments: output path, size in pixels, and the glyph SVG. Defaults write to `renders/` and read `source/t-glyph.svg`.

## Styles

| Script | Render | Look |
| --- | --- | --- |
| `gold-rim.py` | `renders/gold-rim-1024.png` | Glossy cream 't' on a beveled green tile with a gold rim and an inset gradient panel |
| `clay.py` | `renders/clay-1024.png` | Soft matte clay tile with a puffy inflated cream 't' |
| `glass.py` | `renders/glass-1024.png` | Draft. Translucent glass tile with a mint inner glow and a frosted 't'. The glow is brighter than the brand green, the 't' is overexposed, and there are a few white specks on the edges |
| `metal.py` | `renders/metal-1024.png` | Brushed green tile with an engraved border, four brass corner screws, and a thick brushed-gold 't' |

## Conventions

- Keep the brand colors: green `#315b4d`, cream `#f7f6f2` (see `client/public/icon.svg`).
- Renders have a transparent background (RGBA PNG). Keep only final renders in `renders/`, not test iterations.
- Pin the `bpy` version in `blender/requirements.txt`; each release supports one Python version (3.13 for `bpy` 5.3).
- Add a new style as a new script in `blender/` and a matching render in `renders/`.
