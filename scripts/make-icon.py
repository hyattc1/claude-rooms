"""Draws the plugin icon: two overlapping rings on a dark rounded square.

Two sessions, one shared space. Pure standard library, so it runs anywhere:

    python3 scripts/make-icon.py

Writes plugin/.claude-plugin/icon.png (512 x 512).
"""

import math
import os
import struct
import zlib

SIZE = 512
SS = 3  # supersampling factor for smooth edges

BG = (24, 26, 32)
LEFT = (94, 201, 186)   # teal
RIGHT = (245, 178, 76)  # amber
BOTH = (250, 246, 236)  # where they overlap


def rounded_square(x, y, size, radius):
    """Signed distance to a rounded square centered in the canvas."""
    half = size / 2
    dx = abs(x - half) - (half - radius)
    dy = abs(y - half) - (half - radius)
    outside = math.hypot(max(dx, 0), max(dy, 0))
    inside = min(max(dx, dy), 0)
    return outside + inside - radius


def ring(x, y, cx, cy, r, w):
    """True when (x, y) lies on a ring of radius r and stroke width w."""
    return abs(math.hypot(x - cx, y - cy) - r) <= w / 2


def sample(x, y):
    if rounded_square(x, y, SIZE, 112) > 0:
        return None
    r, w = 118, 34
    cy = SIZE / 2
    on_left = ring(x, y, SIZE / 2 - 62, cy, r, w)
    on_right = ring(x, y, SIZE / 2 + 62, cy, r, w)
    if on_left and on_right:
        return BOTH
    if on_left:
        return LEFT
    if on_right:
        return RIGHT
    return BG


def main():
    rows = []
    for py in range(SIZE):
        row = bytearray([0])  # filter type: none
        for px in range(SIZE):
            acc = [0, 0, 0, 0]
            for sy in range(SS):
                for sx in range(SS):
                    c = sample(px + (sx + 0.5) / SS, py + (sy + 0.5) / SS)
                    if c is not None:
                        acc[0] += c[0]
                        acc[1] += c[1]
                        acc[2] += c[2]
                        acc[3] += 1
            n = SS * SS
            if acc[3] == 0:
                row += bytes((0, 0, 0, 0))
            else:
                row += bytes((acc[0] // acc[3], acc[1] // acc[3], acc[2] // acc[3], 255 * acc[3] // n))
        rows.append(bytes(row))

    def chunk(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", SIZE, SIZE, 8, 6, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(b"".join(rows), 9))
    png += chunk(b"IEND", b"")

    out = os.path.join(os.path.dirname(__file__), "..", "plugin", ".claude-plugin", "icon.png")
    with open(out, "wb") as f:
        f.write(png)
    print(f"wrote {os.path.normpath(out)} ({len(png)} bytes)")


if __name__ == "__main__":
    main()
