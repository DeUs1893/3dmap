# Leaf atlas for the trees of Würzburg 3D — runs headless in Blender 4.2+:
#
#   blender -b --factory-startup --python tools/blender/build_foliage.py -- public/textures/foliage.png
#
# 4 x 2 tiles of 512 px. Upper row with leaves, lower row the same twigs bare:
#   0 twig with small leaves   1 twig with large leaves   2 spruce spray   3 dense clump (far LOD)
# Twigs of tiles 0-2 grow from the bottom center upwards, the clump fills its tile.
# Channels (linear data, no alpha): R = brightness, G = coverage, B = wood.
import bpy
import math
import os
import random
import sys
import tempfile
import numpy as np
from mathutils import Matrix, Quaternion, Vector

ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
OUT = os.path.abspath(ARGS[0] if ARGS else 'foliage.png')
TILE = 512

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
rnd = random.Random(11)

# one emissive material that shows the vertex color as is
mat = bpy.data.materials.new('Data')
mat.use_nodes = True
nt = mat.node_tree
nt.nodes.clear()
attr = nt.nodes.new('ShaderNodeVertexColor')
attr.layer_name = 'Data'
emit = nt.nodes.new('ShaderNodeEmission')
nt.links.new(attr.outputs['Color'], emit.inputs['Color'])
nt.links.new(emit.outputs[0], nt.nodes.new('ShaderNodeOutputMaterial').inputs['Surface'])


class Sheet:
    """collects colored polygons of one tile; tile space is -1..1, z towards the viewer"""

    def __init__(self, col, row, center=(0, 0.02, 0)):
        self.center = Vector(center)
        self.o = Vector((col * 2 + 1, 3 - row * 2, 0))
        self.v, self.f, self.c = [], [], []

    def poly(self, pts, tone, wood=0.0):
        b = len(self.v)
        for p in pts:
            # a margin keeps neighboring tiles apart in the small mip levels
            q = Vector((max(-0.955, min(0.955, p.x)), max(-0.985, min(0.955, p.y)), p.z))
            self.v.append(self.o + q)
        self.f.append(tuple(range(b, b + len(pts))))
        self.c.append((tone, 1.0, wood, 1.0))

    def twig(self, a, b, r0, r1, tone=0.55):
        side = (b - a).cross(Vector((0, 0, 1))).normalized()
        self.poly([a - side * r0, a + side * r0, b + side * r1, b - side * r1], tone, 1.0)

    def leaf(self, base, d, length, width, tone):
        """ovate leaf from two halves, folded along the midrib"""
        # irregular outline well inside the tile, never cut off straight
        c = base - self.center
        if c.length > 0.72 + 0.2 * math.sin(math.atan2(c.y, c.x) * 5 + self.o.x):
            return
        d = d.normalized()
        n = Quaternion(d, rnd.gauss(0, 0.55)) @ Vector((0, 0, 1))
        s = d.cross(n).normalized()
        prof = [(0.0, 0.0), (0.16, 0.62), (0.38, 1.0), (0.62, 0.8), (0.84, 0.38), (1.0, 0.0)]
        for sign, shade in ((1, 1.04), (-1, 0.93)):
            edge = [base + d * (t * length) + s * (sign * w * width * 0.5) + n * (w * width * 0.12) for t, w in prof]
            self.poly(edge, tone * shade)

    def build(self):
        me = bpy.data.meshes.new('sheet')
        me.from_pydata(self.v, [], self.f)
        me.materials.append(mat)
        ca = me.color_attributes.new('Data', 'FLOAT_COLOR', 'CORNER')
        for p, c in zip(me.polygons, self.c):
            for li in p.loop_indices:
                ca.data[li].color = c
        scene.collection.objects.link(bpy.data.objects.new('sheet', me))


def rot(d, a):
    return Matrix.Rotation(a, 3, 'Z') @ d


def spray(sheets, start, d, length, r, depth, leaf, z=0.0):
    """a twig with alternating side twigs; sheets = (with leaves, bare)"""
    steps = max(3, int(length / 0.11))
    p = start.copy()
    side = rnd.choice((-1, 1))
    for i in range(steps):
        t = i / steps
        d = rot(d, rnd.gauss(0, 0.1))
        q = p + d * (length / steps)
        q.z = z
        for s in sheets:
            s.twig(p, q, r * (1 - 0.75 * t), r * (1 - 0.75 * (t + 1 / steps)))
        if depth > 0 and t > 0.08:
            spray(sheets, q, rot(d, side * rnd.uniform(0.55, 1.0)), length * rnd.uniform(0.36, 0.56) * (1.1 - 0.5 * t), r * 0.55, depth - 1, leaf, z + rnd.uniform(-0.12, 0.12))
        if depth < 2 and rnd.random() < leaf['density']:
            for k in (side, -side)[: leaf.get('per', 2)]:
                # leaves lying deeper in the spray are darker
                lz = z + rnd.uniform(-0.22, 0.28)
                tone = max(0.18, min(1.0, 0.62 + lz * 1.1 + rnd.gauss(0, 0.07)))
                L = leaf['len'] * rnd.uniform(0.7, 1.15)
                sheets[0].leaf(Vector((q.x, q.y, lz)), rot(d, k * rnd.uniform(0.5, 1.25)), L, L * leaf['wide'], tone)
        side = -side
        p = q
    tip = Vector((p.x, p.y, z + 0.1))
    sheets[0].leaf(tip, d, leaf['len'], leaf['len'] * leaf['wide'], 0.85)


def needles(sheet, start, d, length, r, depth):
    steps = max(6, int(length / 0.028))
    p = start.copy()
    side = 1
    for i in range(steps):
        t = i / steps
        d = rot(d, rnd.gauss(0, 0.02))
        q = p + d * (length / steps)
        sheet.twig(p, q, r * (1 - 0.7 * t), r * (1 - 0.7 * t), 0.4)
        if depth > 0 and i % 7 == 3 and t > 0.05:
            needles(sheet, q, rot(d, side * rnd.uniform(0.75, 0.95)), length * 0.6 * (1.05 - t) * rnd.uniform(0.75, 1.1) + 0.07, r * 0.6, depth - 1)
            side = -side
        for k in (-1, 1):
            for _ in range(2):
                nd = rot(d, k * rnd.uniform(0.45, 1.0))
                b = q + d * rnd.uniform(-0.014, 0.014)
                s = nd.cross(Vector((0, 0, 1))).normalized() * 0.008
                e = b + nd * rnd.uniform(0.06, 0.1)
                z = Vector((0, 0, rnd.uniform(-0.1, 0.2)))
                sheet.poly([b - s + z, b + s + z, e + s * 0.4 + z, e - s * 0.4 + z], max(0.3, min(1, 0.6 + z.z * 1.4 + rnd.gauss(0, 0.07))))
        p = q


small = (Sheet(0, 0), Sheet(0, 1))
for a in (0.0, 0.42, -0.45):
    spray(small, Vector((0, -0.98, 0)), rot(Vector((0, 1, 0)), a), 1.72 - abs(a) * 0.9, 0.02, 2, dict(len=0.15, wide=0.66, density=0.36))
large = (Sheet(1, 0), Sheet(1, 1))
for a in (0.05, 0.5, -0.48):
    spray(large, Vector((0, -0.98, 0)), rot(Vector((0, 1, 0)), a), 1.62 - abs(a) * 0.8, 0.022, 2, dict(len=0.2, wide=0.74, per=1, density=0.5))
spruce = Sheet(2, 0)
needles(spruce, Vector((0, -0.98, 0)), Vector((0, 1, 0)), 1.88, 0.02, 2)
clump = (Sheet(3, 0), Sheet(3, 1))
for i in range(20):
    a = i / 20 * 2 * math.pi + rnd.uniform(-0.2, 0.2)
    d = Vector((math.cos(a), math.sin(a), 0))
    spray(clump, d * rnd.uniform(0.0, 0.1), d, (0.4, 0.85, 0.62, 0.78)[i % 4], 0.015, 2, dict(len=0.085, wide=0.72, density=0.55), rnd.uniform(-0.15, 0.15))
for _ in range(170):
    # the sprays only carry leaves further out: fill the middle
    a, r = rnd.uniform(0, 2 * math.pi), 0.52 * math.sqrt(rnd.random())
    lz = rnd.uniform(-0.35, 0.25)
    clump[0].leaf(Vector((math.cos(a) * r, math.sin(a) * r, lz)), rot(Vector((1, 0, 0)), rnd.uniform(0, 2 * math.pi)), 0.088, 0.062, 0.62 + lz * 1.0)
for s in (*small, *large, spruce, *clump):
    s.build()

cam = bpy.data.objects.new('cam', bpy.data.cameras.new('cam'))
cam.data.type = 'ORTHO'
cam.data.ortho_scale = 8
cam.location = (4, 2, 5)
scene.collection.objects.link(cam)
scene.camera = cam
scene.render.engine = 'CYCLES'
scene.cycles.samples = 48
scene.cycles.use_denoising = False
scene.cycles.max_bounces = 0
scene.render.resolution_x = TILE * 4
scene.render.resolution_y = TILE * 2
scene.render.film_transparent = True
scene.view_settings.view_transform = 'Raw'
scene.render.image_settings.file_format = 'OPEN_EXR'
tmp = os.path.join(tempfile.mkdtemp(), 'foliage.exr')
scene.render.filepath = tmp
bpy.ops.render.render(write_still=True)

img = bpy.data.images.load(tmp)
W, H = img.size
px = np.empty(W * H * 4, dtype=np.float32)
img.pixels.foreach_get(px)
px = px.reshape(H, W, 4)
cover = px[..., 3]
# spread brightness and wood beyond the leaf edges, otherwise mipmaps darken them
num = np.stack([px[..., 0], px[..., 2]], -1)
den = cover.copy()
out = np.where(den[..., None] > 0.02, num / np.maximum(den, 1e-4)[..., None], 0)
known = den > 0.02
for _ in range(9):
    n2, d2 = num.copy(), den.copy()
    for ax in (0, 1):
        for s in (-1, 1):
            step = 2 ** min(_, 5)
            n2 += np.roll(num, s * step, ax)
            d2 += np.roll(den, s * step, ax)
    num, den = n2, d2
    fresh = ~known & (den > 0.02)
    out[fresh] = (num / np.maximum(den, 1e-4)[..., None])[fresh]
    known |= fresh
out[~known] = (0.6, 0)
res = np.ones((H, W, 4), dtype=np.float32)
res[..., 0] = out[..., 0]
res[..., 1] = cover
res[..., 2] = out[..., 1]
# spruce keeps its needles: same tile in both rows
res[:TILE, 2 * TILE:3 * TILE] = res[TILE:, 2 * TILE:3 * TILE]
final = bpy.data.images.new('foliage', W, H, alpha=False, is_data=True)
final.pixels.foreach_set(np.clip(res, 0, 1).ravel())
final.filepath_raw = OUT
final.file_format = 'PNG'
final.save()
for c in range(4):
    print('tile', c, 'coverage', [round(float(res[r, c * TILE:(c + 1) * TILE, 1].mean()), 3) for r in (slice(TILE, None), slice(0, TILE))])
print('wrote', OUT)
