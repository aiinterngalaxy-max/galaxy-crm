"""Cuts the Touch Panel Glass icons out of "Galaxy Panel Vitrum Glass_A series.pdf" into public/icons/glass.

  py scripts/extract-glass-icons.py "<glass sheet.pdf>" [contact-sheet.png]

The sheet is vector art with the icon number printed under each icon. Every number is matched with the drawings
just above it; those are rendered large, and saved as white line art on transparent (like the other sets).
Run scripts/build-icon-data.py afterwards."""
import pathlib, re, sys
import pymupdf
from PIL import Image

root = pathlib.Path(__file__).resolve().parent.parent
target = root / 'public' / 'icons' / 'glass'
target.mkdir(parents=True, exist_ok=True)
doc = pymupdf.open(sys.argv[1])
made = []
for page in doc:
    numbers = [w for w in page.get_text('words') if re.fullmatch(r'\d{2,3}', w[4])]
    drawings = [d['rect'] for d in page.get_drawings() if d['rect'].width > 0.2 or d['rect'].height > 0.2]
    # each drawing belongs to the nearest number under it (a row can hold 14 icons, so a fixed window would
    # swallow the neighbours)
    owned = {w[4]: [] for w in numbers}
    for r in drawings:
        cands = [w for w in numbers if r.y1 <= w[1] + 1 and r.y0 >= w[1] - 70]
        if not cands:
            continue
        row_top = min(w[1] for w in cands if w[1] + 1 >= r.y1)  # the row of numbers directly under the drawing
        near = min((w for w in cands if abs(w[1] - row_top) < 4), key=lambda w: abs((r.x0 + r.x1) / 2 - (w[0] + w[2]) / 2))
        owned[near[4]].append(r)
    for w in numbers:
        mine = owned[w[4]]
        if not mine:
            print('no art for', w[4]); continue
        box = pymupdf.Rect(min(r.x0 for r in mine), min(r.y0 for r in mine), max(r.x1 for r in mine), max(r.y1 for r in mine))
        pad = 1.5
        clip = pymupdf.Rect(box.x0 - pad, box.y0 - pad, box.x1 + pad, box.y1 + pad)
        pix = page.get_pixmap(dpi=700, clip=clip, colorspace=pymupdf.csGRAY)
        gray = Image.frombytes('L', (pix.width, pix.height), pix.samples)
        alpha = gray.point(lambda v: 255 - v)
        scale = 122 / max(alpha.size)
        alpha = alpha.resize((max(1, round(alpha.width * scale)), max(1, round(alpha.height * scale))), Image.LANCZOS)
        out = Image.new('RGBA', (128, 128), (255, 255, 255, 0))
        white = Image.new('RGBA', alpha.size, (255, 255, 255, 255))
        white.putalpha(alpha)
        out.paste(white, ((128 - alpha.width) // 2, (128 - alpha.height) // 2))
        out.save(target / ('g' + w[4].zfill(3) + '.png'), optimize=True)
        made.append(w[4])
print(len(made), 'glass icons:', ' '.join(sorted(made, key=int)))
if len(sys.argv) > 2:  # contact sheet to eyeball the cut
    names = sorted(made, key=int)
    cols = 16
    sheet = Image.new('RGB', (cols * 72, ((len(names) + cols - 1) // cols) * 84), (30, 30, 30))
    from PIL import ImageDraw
    dr = ImageDraw.Draw(sheet)
    for i, n in enumerate(names):
        im = Image.open(target / ('g' + n.zfill(3) + '.png')).resize((64, 64))
        sheet.paste(im, ((i % cols) * 72 + 4, (i // cols) * 84 + 2), im)
        dr.text(((i % cols) * 72 + 22, (i // cols) * 84 + 68), n, fill=(255, 200, 80))
    sheet.save(sys.argv[2])
