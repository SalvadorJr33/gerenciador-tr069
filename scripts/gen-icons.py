#!/usr/bin/env python3
"""Gera os icones do PWA (PNG) sem dependencias: fundo azul + simbolo de sinal (roteador/wifi)."""
import math, struct, sys, zlib, os
out = sys.argv[1]
BG = (27, 120, 194); FG = (255, 255, 255)

def render(size, rounded, glyph_scale):
    ss = 3; px = bytearray()
    cx = size / 2; cy = size * (0.5 + 0.13 * glyph_scale)
    rad = size * 0.5 * 0.0 + size * 0.07  # raio do canto
    def inside_round(x, y):
        if not rounded: return True
        r = size * 0.22
        dx = max(r - x, 0, x - (size - r)); dy = max(r - y, 0, y - (size - r))
        return dx * dx + dy * dy <= r * r
    arcs = [0.16, 0.27, 0.38]; w = 0.052
    for j in range(size):
        px.append(0)
        for i in range(size):
            a = r = g = b = 0
            for sj in range(ss):
                for si in range(ss):
                    x = i + (si + .5) / ss; y = j + (sj + .5) / ss
                    if not inside_round(x, y): continue
                    a += 1
                    dx = (x - cx) / size / glyph_scale; dy = (y - cy) / size / glyph_scale
                    d = math.hypot(dx, dy); ang = math.degrees(math.atan2(-dy, dx))
                    on = d <= 0.045 or any(abs(d - ar) <= w / 2 and 45 <= ang <= 135 for ar in arcs)
                    c = FG if on else BG
                    r += c[0]; g += c[1]; b += c[2]
            n = ss * ss
            if a == 0: px += bytes((0, 0, 0, 0))
            else: px += bytes((r // a, g // a, b // a, 255 * a // n))
    return bytes(px)

def png(path, size, rounded, gs):
    raw = render(size, rounded, gs)
    def ch(t, d): c = struct.pack('>I', len(d)) + t + d; return c + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    data = b'\x89PNG\r\n\x1a\n' + ch(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)) + ch(b'IDAT', zlib.compress(raw, 9)) + ch(b'IEND', b'')
    open(path, 'wb').write(data)

os.makedirs(out, exist_ok=True)
png(f'{out}/icon-192.png', 192, True, 1.05)
png(f'{out}/icon-512.png', 512, True, 1.05)
png(f'{out}/icon-maskable-512.png', 512, False, 0.9)   # area segura: simbolo menor, fundo sangrando
png(f'{out}/apple-touch-icon.png', 180, False, 1.0)     # iOS aplica o proprio arredondamento
