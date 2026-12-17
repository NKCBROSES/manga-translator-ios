"""Generate app/toolbar icons without third-party libraries (pure Python + zlib).

Draws a rounded teal tile with two overlapping speech bubbles and a spark.
Outputs:
  App/Assets.xcassets/AppIcon.appiconset/icon-1024.png
  web/assets/icon-{48,96,128,256,512}.png
"""
import os
import struct
import zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def clamp(v, lo=0.0, hi=1.0):
    return lo if v < lo else hi if v > hi else v


def smooth(edge0, edge1, x):
    t = clamp((x - edge0) / (edge1 - edge0))
    return t * t * (3 - 2 * t)


def mix(a, b, t):
    return tuple(a[i] + (b[i] - a[i]) * t for i in range(4))


def rounded_rect(px, py, cx, cy, hw, hh, r):
    dx = abs(px - cx) - (hw - r)
    dy = abs(py - cy) - (hh - r)
    outside = (max(dx, 0.0) ** 2 + max(dy, 0.0) ** 2) ** 0.5
    inside = min(max(dx, dy), 0.0)
    return outside + inside - r  # negative inside


def circle(px, py, cx, cy, r):
    return ((px - cx) ** 2 + (py - cy) ** 2) ** 0.5 - r


def triangle(px, py, a, b, c):
    def edge(p, q):
        return (px - p[0]) * (q[1] - p[1]) - (py - p[1]) * (q[0] - p[0])

    def distance(p, q, x, y):
        length = ((q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2) ** 0.5
        d = (x - p[0]) * (q[1] - p[1]) - (y - p[1]) * (q[0] - p[0])
        return d / length if length else 0.0

    cx, cy = (a[0] + b[0] + c[0]) / 3.0, (a[1] + b[1] + c[1]) / 3.0
    orientation = 1.0 if min(distance(a, b, cx, cy), distance(b, c, cx, cy), distance(c, a, cx, cy)) > 0 else -1.0
    inner = min(distance(a, b, px, py) * orientation, distance(b, c, px, py) * orientation, distance(c, a, px, py) * orientation)
    return -inner


def sample(u, v):
    """Return RGBA (0..1 floats) for normalized coordinates u,v in [0,1]."""
    # Background tile gradient
    top = (0.055, 0.165, 0.200, 1.0)
    bottom = (0.090, 0.250, 0.290, 1.0)
    col = mix(top, bottom, clamp(v))
    # Soft vignette highlight in the top-left
    glow = clamp(1.0 - ((u - 0.25) ** 2 + (v - 0.2) ** 2) / 0.5)
    col = mix(col, (0.18, 0.42, 0.44, 1.0), 0.35 * glow)

    # Back bubble (mint), slightly bottom-right
    d_back = rounded_rect(u, v, 0.60, 0.58, 0.27, 0.205, 0.085)
    a = 1.0 - smooth(-0.004, 0.004, d_back)
    col = mix(col, (0.50, 0.80, 0.72, 1.0), a)
    # Back bubble tail
    d_tail = triangle(u, v, (0.72, 0.74), (0.84, 0.86), (0.66, 0.80))
    a = 1.0 - smooth(-0.004, 0.004, d_tail)
    col = mix(col, (0.50, 0.80, 0.72, 1.0), a)

    # Shadow under front bubble
    d_shadow = rounded_rect(u, v, 0.42, 0.435, 0.275, 0.215, 0.09)
    a = (1.0 - smooth(-0.03, 0.05, d_shadow)) * 0.35
    col = mix(col, (0.02, 0.10, 0.12, 1.0), a)

    # Front bubble (near white), slightly top-left
    d_front = rounded_rect(u, v, 0.41, 0.41, 0.275, 0.215, 0.09)
    a = 1.0 - smooth(-0.004, 0.004, d_front)
    col = mix(col, (0.93, 0.985, 0.972, 1.0), a)
    d_ftail = triangle(u, v, (0.25, 0.60), (0.20, 0.74), (0.35, 0.635))
    a = 1.0 - smooth(-0.004, 0.004, d_ftail)
    col = mix(col, (0.93, 0.985, 0.972, 1.0), a)

    # Three text bars inside the front bubble
    ink = (0.205, 0.380, 0.415, 1.0)
    for (cx, cy, hw) in ((0.41, 0.335, 0.155), (0.41, 0.410, 0.155), (0.36, 0.485, 0.105)):
        d = rounded_rect(u, v, cx, cy, hw, 0.022, 0.022)
        a = 1.0 - smooth(-0.004, 0.004, d)
        col = mix(col, ink, a)

    # Spark (four-point star) top-right
    sx, sy = 0.80, 0.22
    dx, dy = abs(u - sx), abs(v - sy)
    d_spark = (dx ** 0.5 + dy ** 0.5) - 0.105
    a = 1.0 - smooth(-0.006, 0.006, d_spark)
    col = mix(col, (0.76, 0.96, 0.90, 1.0), a)
    return col


def render(size):
    ss = 2 if size <= 256 else 1
    n = size * ss
    full = []
    for y in range(n):
        v = (y + 0.5) / n
        row = bytearray()
        for x in range(n):
            u = (x + 0.5) / n
            r, g, b, a = sample(u, v)
            row += bytes((int(clamp(r) * 255 + 0.5), int(clamp(g) * 255 + 0.5), int(clamp(b) * 255 + 0.5), 255))
        full.append(row)
    if ss == 1:
        return [bytes(r) for r in full]
    rows = []
    for y in range(size):
        top, bottom = full[2 * y], full[2 * y + 1]
        small = bytearray()
        for x in range(size):
            i = x * 8
            for c in range(3):
                small.append((top[i + c] + top[i + 4 + c] + bottom[i + c] + bottom[i + 4 + c] + 2) // 4)
            small.append(255)
        rows.append(bytes(small))
    return rows


def write_png(path, size, rows):
    raw = b''.join(b'\x00' + r for r in rows)

    def chunk(tag, data):
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF)

    png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)) \
        + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'wb') as f:
        f.write(png)


def main():
    targets = [('App/Assets.xcassets/AppIcon.appiconset/icon-1024.png', 1024, False)]
    for s in (48, 96, 128, 256, 512):
        targets.append((f'web/assets/icon-{s}.png', s, True))
    cache = {}
    for rel, size, rounded in targets:
        base = 1024 if rounded else None
        if size in cache:
            rows = cache[size]
        else:
            rows = render(size)
            cache[size] = rows
        out = os.path.join(ROOT, rel)
        if rounded:
            # Toolbar icons: apply iOS-like squircle mask via alpha on corners
            masked = []
            n = size
            for y, row in enumerate(rows):
                v = (y + 0.5) / n
                dst = bytearray()
                for x in range(n):
                    u = (x + 0.5) / n
                    d = rounded_rect(u, v, 0.5, 0.5, 0.5, 0.5, 0.225)
                    # For 48px keep the tile full-bleed with small radius for crispness.
                    a = 1.0 - smooth(-1.2 / n, 1.2 / n, d)
                    px = row[x * 4:x * 4 + 3]
                    dst += bytes((px[0], px[1], px[2], int(a * 255 + 0.5)))
                masked.append(bytes(dst))
            rows_out = masked
        else:
            rows_out = rows
        write_png(out, size, rows_out)
        print('wrote', rel, size)


if __name__ == '__main__':
    main()
