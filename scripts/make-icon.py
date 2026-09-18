from pathlib import Path
from PIL import Image, ImageDraw

root = Path(__file__).resolve().parents[1] / 'assets'
iconset = root / 'Duet.iconset'
iconset.mkdir(parents=True, exist_ok=True)
im = Image.new('RGBA', (1024, 1024))
d = ImageDraw.Draw(im)
d.rounded_rectangle((40, 40, 984, 984), radius=210, fill='#11191f', outline='#2c3a42', width=7)
bars = Image.new('RGBA', (1024, 1024))
b = ImageDraw.Draw(bars)
b.rounded_rectangle((325, 240, 476, 730), radius=65, fill='#7de4c2')
b.rounded_rectangle((535, 300, 686, 790), radius=65, fill='#efb18b')
bars = bars.rotate(22, resample=Image.Resampling.BICUBIC)
im.alpha_composite(bars)
im.save(root / 'icon.png')
im.save(root / 'Duet.icns', format='ICNS')
for size in [16, 32, 128, 256, 512]:
    for scale in [1, 2]:
        im.resize((size*scale, size*scale), Image.Resampling.LANCZOS).save(iconset / f'icon_{size}x{size}{"@2x" if scale == 2 else ""}.png')
