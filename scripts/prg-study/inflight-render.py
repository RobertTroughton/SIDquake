"""Draw recorded frames of the "Inflight entertainment" bars with the PRG's own charsets.

    python3 inflight-render.py mem.bin frames.json out.png 1729,1740,2200

mem.bin must be unpack.py's output from BEFORE init: init writes colour RAM,
which the RAM-only core stores over the $D800 charset. A reconstruction from
memory, not a VICE capture: palette and colour-RAM handling are assumed.
"""
import json
import sys
from PIL import Image, ImageDraw

PAL = [(0, 0, 0), (255, 255, 255), (129, 51, 56), (117, 206, 200), (142, 60, 151), (86, 172, 77),
       (46, 44, 155), (237, 241, 113), (142, 80, 41), (85, 56, 0), (196, 108, 113), (74, 74, 74),
       (123, 123, 123), (169, 255, 159), (112, 109, 235), (178, 178, 178)]
mem = open(sys.argv[1], 'rb').read()
frames = json.load(open(sys.argv[2]))
picks = [int(x) for x in sys.argv[4].split(',')]
height_to_char = mem[0xFE58:0xFE58 + 49]
row_charsets = [0xD000, 0xD800, 0xE000, 0xE800, 0xF000, 0xF800]  # $D018 $E4..$EE, top to bottom
S, W, H, GAP = 3, 320, 48, 14
img = Image.new('RGB', (W * S, (H + GAP) * len(picks) * S), (40, 40, 40))
draw = ImageDraw.Draw(img)
for k, fi in enumerate(picks):
    f = frames[fi]
    colours = [0, f['d022'] & 15, f['d023'] & 15, f['rowcol'] & 7]
    y0 = k * (H + GAP) * S
    draw.text((4, y0 + 2), 'frame %d (%.2fs)' % (fi, fi / 50.125), fill=(255, 255, 255))
    for bar in range(40):
        code = height_to_char[f['bars'][bar]]
        for row, base in enumerate(row_charsets):
            for line in range(8):
                byte = mem[base + code * 8 + line]
                for p in range(4):
                    rgb = PAL[colours[(byte >> (6 - 2 * p)) & 3]]
                    x, y = bar * 8 + p * 2, GAP + row * 8 + line
                    draw.rectangle([x * S, y0 + y * S, (x + 2) * S - 1, y0 + (y + 1) * S - 1], fill=rgb)
img.save(sys.argv[3])
