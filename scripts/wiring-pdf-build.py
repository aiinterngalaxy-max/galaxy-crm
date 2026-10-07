"""Client PDF: the marked layout (scripts/wiring-pdf.ts output) then one table per room.
   python scripts/wiring-pdf-build.py <picture.png> <table.json> <out.pdf> "<title>" "<note>" "<footer>" [<notes.json> [<quotation.pdf>]]
   The quotation PDF, when given, is appended page by page so the file carries everything the quotation says.
"""
import json, sys
from PIL import Image
from reportlab.lib.pagesizes import A4, landscape
from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer, Image as RLImage, Table, TableStyle, PageBreak
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.lib import colors

png, table, out, title, note, footer = sys.argv[1:7]
notes = json.load(open(table.replace(".json", ".notes.json"), encoding="utf8")) if len(sys.argv) < 8 else json.load(open(sys.argv[7], encoding="utf8"))
S = getSampleStyleSheet()
rows = json.load(open(table, encoding='utf8'))
w, h = Image.open(png).size
land = w > h
page = landscape(A4) if land else A4
doc = SimpleDocTemplate(out, pagesize=page, leftMargin=28, rightMargin=28, topMargin=26, bottomMargin=26)
maxw, maxh = page[0] - 56, page[1] - 90
sc = min(maxw / w, maxh / h)
el = [Paragraph(title, S['Heading2']), RLImage(png, width=w * sc, height=h * sc), PageBreak(), Paragraph(note, S['BodyText']), Spacer(1, 6)]
rooms = []
for r in rows:
    if r['room'] not in rooms: rooms.append(r['room'])
cw = [40, 230, page[0] - 56 - 270]
for room in rooms:
    rs = [r for r in rows if r['room'] == room]
    el.append(Paragraph(room.title() if room != 'MAIN DOOR / ENTRANCE' else room, S['Heading3']))
    t = Table([["Sr.", "Item", "Placement"]] + [[r['n'], Paragraph(r['item'], S['BodyText']), Paragraph(r['placement'], S['BodyText'])] for r in rs], colWidths=cw, repeatRows=1)
    t.setStyle(TableStyle([('BACKGROUND', (0, 0), (-1, 0), colors.HexColor(rs[0]['colour'])), ('TEXTCOLOR', (0, 0), (-1, 0), colors.white), ('GRID', (0, 0), (-1, -1), .4, colors.grey), ('FONTSIZE', (0, 0), (-1, -1), 8.5), ('VALIGN', (0, 0), (-1, -1), 'TOP')]))
    el += [t, Spacer(1, 6)]
el.append(Paragraph(footer, S['BodyText']))
if notes:
    el.append(Spacer(1, 6)); el.append(Paragraph('Notes', S['Heading3']))
    for n in notes: el.append(Paragraph('- ' + n, S['BodyText']))
doc.build(el)
if len(sys.argv) > 8:
    import pymupdf as fitz
    merged = fitz.open(out)
    with fitz.open(sys.argv[8]) as q:
        merged.insert_pdf(q)
    merged.save(out + '.tmp'); merged.close()
    import os; os.replace(out + '.tmp', out)
print(out)
