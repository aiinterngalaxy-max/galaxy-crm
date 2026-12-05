"""Cuts the Elysia icons out of the two Galaxy sheets into public/icons/{elysia,skin}.

  py scripts/extract-elysia-icons.py "<aluminium sheet.pdf>" "<skin sheet.pdf>"

Each icon on a sheet is its own picture with the sheet number printed underneath; the number is cut off
and the line art saved as white on transparent. Run scripts/build-icon-data.py afterwards."""
import io, pathlib, sys
import fitz  # PyMuPDF
from PIL import Image

root = pathlib.Path(__file__).resolve().parent.parent

# Sheet order, left to right and top to bottom.
ALUMINIUM = [str(n) for n in range(1, 112) if n not in (8, 24, 31, 37, 49, 51, 53)]
ALUMINIUM.insert(ALUMINIUM.index('32') + 1, '32b')
SKIN = ('1 2 2b 02(2) 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 18b 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 '
        '34.2 34 35 36 37 38 39 40 41 41b 42 43 44 45 46 47 48 49 50 '
        '101 118 104 127 135 136 137 159 171 180 183 '
        '202 203 204 205 206 208 209 210 211 212 214 215 216 218 219 220').split()


def pictures(pdf, count):
    doc = fitz.open(pdf)
    # the wide picture is the Galaxy logo; the skin sheet starts with 7 photos of the plates
    found = [i for i in doc[0].get_image_info(xrefs=True) if i['width'] != 1004]
    found.sort(key=lambda i: (round(i['bbox'][1] / 20), i['bbox'][0]))
    found = found[len(found) - count:]
    return [Image.open(io.BytesIO(doc.extract_image(i['xref'])['image'])).convert('L') for i in found]


def cut(picture):
    big = picture.resize((picture.width * 8, picture.height * 8), Image.LANCZOS)
    ink = big.point(lambda v: 255 if v < 205 else 0)
    # rows of ink, grouped; the lowest group is the sheet number
    groups, start = [], None
    filled = [ink.crop((0, y, ink.width, y + 1)).getbbox() is not None for y in range(ink.height)] + [False]
    for y, on in enumerate(filled):
        if on and start is None:
            start = y
        elif not on and start is not None:
            if y - start >= 6:  # ignore stray specks
                groups.append((start, y))
            start = None
    assert len(groups) >= 2, 'no number found under an icon'
    art = big.crop((0, groups[0][0], big.width, groups[-2][1]))
    box = art.point(lambda v: 255 if v < 205 else 0).getbbox()
    art = art.crop(box)
    darkness = art.point(lambda v: 255 - v)
    top = sorted(darkness.tobytes())[int(art.width * art.height * 0.98)]
    # paper noise goes fully clear, the line goes fully solid, edges stay soft
    low, high = 30, max(80, int(top * 0.85))
    alpha = darkness.point(lambda v: max(0, min(255, (v - low) * 255 // (high - low))))
    scale = 122 / max(alpha.size)
    alpha = alpha.resize((max(1, round(alpha.width * scale)), max(1, round(alpha.height * scale))), Image.LANCZOS)
    out = Image.new('RGBA', (128, 128), (255, 255, 255, 0))
    white = Image.new('RGBA', alpha.size, (255, 255, 255, 255))
    white.putalpha(alpha)
    out.paste(white, ((128 - alpha.width) // 2, (128 - alpha.height) // 2))
    return out


for pdf, folder, names, file_name in (
    (sys.argv[1], 'elysia', ALUMINIUM, lambda n: 'e' + n.zfill(3)),
    (sys.argv[2], 'skin', SKIN, lambda n: 's' + n.replace('(', '_').replace(')', '')),
):
    target = root / 'public' / 'icons' / folder
    for old in target.glob('*.png'):
        old.unlink()
    for name, picture in zip(names, pictures(pdf, len(names)), strict=True):
        cut(picture).save(target / (file_name(name) + '.png'), optimize=True)
    print(folder, len(names), 'icons')
