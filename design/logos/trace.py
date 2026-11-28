# Traces a single-colour mark from a bitmap: marching squares with sub-pixel edges, then
# Ramer-Douglas-Peucker. Usage: python3 -I trace.py <png> <out.d> [dark|color] [threshold]
import sys, math
from PIL import Image
src, out = sys.argv[1], sys.argv[2]
mode = sys.argv[3] if len(sys.argv) > 3 else 'dark'
T = int(sys.argv[4]) if len(sys.argv) > 4 else 128
rgba = Image.open(src).convert('RGBA'); W, H = rgba.size; R = rgba.load()
im = Image.new('L', (W, H)); P = im.load()
for yy in range(H):
    for xx in range(W):
        r, g, b, a = R[xx, yy]
        if a < 128: P[xx, yy] = 255
        elif mode == 'color': P[xx, yy] = min(r, g, b)
        else: P[xx, yy] = (r * 299 + g * 587 + b * 114) // 1000
def v(x, y):
    if x < 0 or y < 0 or x >= W or y >= H: return 255
    return P[x, y]
# value grid at pixel centres; ink = value < T
def lerp(a, b, va, vb):
    t = (T - va) / (vb - va) if vb != va else 0.5
    return (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)
segs = []
for y in range(-1, H):
    for x in range(-1, W):
        c = [(x, y), (x + 1, y), (x + 1, y + 1), (x, y + 1)]
        vals = [v(*p) for p in c]
        ins = [val < T for val in vals]
        idx = sum(1 << i for i in range(4) if ins[i])
        if idx in (0, 15): continue
        e = {}
        for i in range(4):
            j = (i + 1) % 4
            if ins[i] != ins[j]: e[i] = lerp(c[i], c[j], vals[i], vals[j])
        k = sorted(e)
        if len(k) == 2:
            segs.append((e[k[0]], e[k[1]]))
        else:  # saddle: pair edges by centre value
            centre = sum(vals) / 4 < T
            pairs = [(0, 1), (2, 3)] if centre == ins[1] else [(0, 3), (1, 2)]
            for a, b in pairs: segs.append((e[a], e[b]))
# join segments into loops
key = lambda p: (round(p[0], 4), round(p[1], 4))
adj = {}
for a, b in segs:
    adj.setdefault(key(a), []).append(b); adj.setdefault(key(b), []).append(a)
used = set(); loops = []
for a, b in segs:
    if (key(a), key(b)) in used: continue
    loop = [a]; prev = a; cur = b; used.add((key(a), key(b))); used.add((key(b), key(a)))
    while key(cur) != key(a):
        loop.append(cur)
        nxt = [n for n in adj[key(cur)] if (key(cur), key(n)) not in used]
        if not nxt: break
        n = nxt[0]; used.add((key(cur), key(n))); used.add((key(n), key(cur))); prev, cur = cur, n
    if len(loop) > 8: loops.append(loop)
def rdp(pts, eps):
    if len(pts) < 3: return pts
    a, b = pts[0], pts[-1]; dx, dy = b[0] - a[0], b[1] - a[1]; L = math.hypot(dx, dy) or 1e-9
    d = [abs(dy * (p[0] - a[0]) - dx * (p[1] - a[1])) / L for p in pts[1:-1]]
    i = max(range(len(d)), key=d.__getitem__)
    if d[i] > eps: return rdp(pts[:i + 2], eps)[:-1] + rdp(pts[i + 1:], eps)
    return [a, b]
paths = []
for loop in loops:
    far = max(range(len(loop)), key=lambda i: math.hypot(loop[i][0] - loop[0][0], loop[i][1] - loop[0][1]))
    s = rdp(loop[:far + 1], 0.2)[:-1] + rdp(loop[far:] + [loop[0]], 0.2)[:-1]
    # pixel centres sit at +0.5
    paths.append('M' + ' L'.join(f'{p[0] + 0.5:.2f} {p[1] + 0.5:.2f}' for p in s) + 'Z')
d = ''.join(paths)
xs = [float(t) for p in paths for t in p.replace('M', ' ').replace('L', ' ').replace('Z', ' ').split()[0::2]]
ys = [float(t) for p in paths for t in p.replace('M', ' ').replace('L', ' ').replace('Z', ' ').split()[1::2]]
open(out, 'w').write(d)
print('bbox', min(xs), min(ys), max(xs), max(ys), 'size', W, H)
print(len(loops), 'loops', len(d), 'chars')
