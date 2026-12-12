"""Export a standard favicon set for every rendered icon style.

Usage:  python export_favicons.py [style ...]     (default: every renders/<style>-1024.png)

Reads  renders/<style>-1024.png  (transparent RGBA)
Writes favicons/<style>/ with:
  favicon.ico                 16, 32 and 48 px in one file
  favicon-16x16.png, favicon-32x32.png, favicon-48x48.png
  apple-touch-icon.png        180 px, opaque (iOS fills transparency with black)
  icon-192.png, icon-512.png  web app manifest icons, transparent
  icon-maskable-512.png       512 px, full-bleed brand green, icon inside the 80% safe zone
"""
import sys
from pathlib import Path

from PIL import Image

HERE = Path(__file__).resolve().parent
BRAND_GREEN = (0x31, 0x5B, 0x4D, 255)
PADDING = 0.03  # transparent margin around the cropped icon, as a fraction of its size


def square_crop(image):
    """Crop to the icon's bounding box, padded to a centered square."""
    left, top, right, bottom = image.getchannel('A').point(lambda a: 255 if a > 8 else 0).getbbox()
    side = round(max(right - left, bottom - top) * (1 + 2 * PADDING))
    cx, cy = (left + right) / 2, (top + bottom) / 2
    box = (round(cx - side / 2), round(cy - side / 2), round(cx + side / 2), round(cy + side / 2))
    canvas = Image.new('RGBA', (side, side), (0, 0, 0, 0))
    canvas.paste(image.crop(box), (0, 0))
    return canvas


def resized(image, size):
    return image.resize((size, size), Image.LANCZOS)


def on_background(image, size, scale=1.0):
    canvas = Image.new('RGBA', (size, size), BRAND_GREEN)
    inner = resized(image, round(size * scale))
    offset = (size - inner.width) // 2
    canvas.alpha_composite(inner, (offset, offset))
    return canvas.convert('RGB')


def export(style):
    source = HERE / 'renders' / f'{style}-1024.png'
    out = HERE / 'favicons' / style
    out.mkdir(parents=True, exist_ok=True)
    icon = square_crop(Image.open(source).convert('RGBA'))
    for size in (16, 32, 48):
        resized(icon, size).save(out / f'favicon-{size}x{size}.png', optimize=True)
    resized(icon, 48).save(out / 'favicon.ico', sizes=[(16, 16), (32, 32), (48, 48)])
    on_background(icon, 180).save(out / 'apple-touch-icon.png', optimize=True)
    resized(icon, 192).save(out / 'icon-192.png', optimize=True)
    resized(icon, 512).save(out / 'icon-512.png', optimize=True)
    on_background(icon, 512, scale=0.72).save(out / 'icon-maskable-512.png', optimize=True)
    print(f'{style}: {len(list(out.iterdir()))} files -> {out.relative_to(HERE.parent.parent)}')


if __name__ == '__main__':
    styles = sys.argv[1:] or sorted(p.name[:-len('-1024.png')] for p in (HERE / 'renders').glob('*-1024.png'))
    for name in styles:
        export(name)
