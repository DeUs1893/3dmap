# Tree factory for Würzburg 3D — runs headless in Blender 4.2+:
#
#   blender -b --factory-startup --python tools/blender/build_trees.py -- public/models/trees.glb
#
# Deciduous trees grow their branches by space colonization: points scattered
# in the crown attract the nearest twig until all of them are reached. The
# foliage is a set of cards at the twig ends, textured with the leaf atlas
# (tools/blender/build_foliage.py). Materials: "Paint" = foliage (tinted per
# instance in the app), "Bark" = wood. Card normals point out of the crown so
# it shades as one soft volume; the vertex color holds how open a spot is to the
# sky. Each tree comes with two far LODs: <name>_lod1 has fewer and larger cards on
# the same branches, <name>_lod2 is a handful of them for the distance. +Y up in the export, origin at the foot.
import bpy
import math
import random
import sys
from mathutils import Matrix, Quaternion, Vector, noise
from mathutils.kdtree import KDTree

ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
OUT = ARGS[0] if ARGS else 'trees.glb'

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
UP = Vector((0, 0, 1))


def srgb(h):
    def c(v):
        v /= 255.0
        return v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4
    return (c((h >> 16) & 255), c((h >> 8) & 255), c(h & 255))


def material(name, color, rough):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    bsdf = m.node_tree.nodes.get('Principled BSDF')
    bsdf.inputs['Base Color'].default_value = (*color, 1.0)
    bsdf.inputs['Roughness'].default_value = rough
    return m


PAINT = material('Paint', (1, 1, 1), 0.9)
BARK = material('Bark', srgb(0x6b5d4e), 0.95)


class Builder:
    """vertex soup with normals, sky openness and atlas UVs"""

    def __init__(self):
        self.v, self.n, self.o, self.uv, self.f, self.m = [], [], [], [], [], []

    def vert(self, p, n, o, uv=(0.0, 0.0)):
        self.v.append(tuple(p))
        self.n.append(tuple(n))
        self.o.append(o)
        self.uv.append(uv)
        return len(self.v) - 1

    def tube(self, pts, radii, segs, openness):
        """swept tube along pts; openness(p) → 0..1"""
        d = (pts[1] - pts[0]).normalized()
        side = d.orthogonal().normalized()
        prev = None
        for k, p in enumerate(pts):
            t = (pts[min(k + 1, len(pts) - 1)] - pts[max(k - 1, 0)]).normalized()
            side = (side - t * side.dot(t)).normalized()
            up = t.cross(side)
            ring = []
            for i in range(segs):
                a = i / segs * 2 * math.pi
                nn = side * math.cos(a) + up * math.sin(a)
                ring.append(self.vert(p + nn * radii[k], nn, openness(p)))
            if prev:
                for i in range(segs):
                    j = (i + 1) % segs
                    self.f.append((prev[i], prev[j], ring[j], ring[i]))
                    self.m.append(1)
            prev = ring

    def card(self, tile, base, axis, face, size, crown, centered=False):
        """leaf card: grows from base along axis, or lies centered on base"""
        axis = axis.normalized()
        side = axis.cross(face).normalized()
        nrm = side.cross(axis)
        half = size / 2
        idx = []
        for sx, sy, u, v in ((-1, 0, 0, 0), (1, 0, 1, 0), (1, 1, 1, 1), (-1, 1, 0, 1)):
            p = base + side * (sx * half) + axis * ((sy - (0.5 if centered else 0.0)) * size)
            out = crown.outward(p)
            n = (out * 0.8 + nrm * (0.2 if nrm.dot(out) > 0 else -0.2)).normalized()
            idx.append(self.vert(p, n, crown.openness(p), ((tile + u) / 4, 0.5 + v / 2)))
        self.f.append(tuple(idx))
        self.m.append(0)

    def build(self, name):
        me = bpy.data.meshes.new(name)
        me.from_pydata(self.v, [], self.f)
        me.materials.append(PAINT)
        me.materials.append(BARK)
        me.polygons.foreach_set('material_index', self.m)
        me.polygons.foreach_set('use_smooth', [True] * len(self.f))
        uv = me.uv_layers.new(name='UVMap')
        for loop in me.loops:
            uv.data[loop.index].uv = self.uv[loop.vertex_index]
        ca = me.color_attributes.new('AO', 'FLOAT_COLOR', 'POINT')
        for i, o in enumerate(self.o):
            ca.data[i].color = (o, o, o, 1)
        me.color_attributes.active_color = ca
        me.normals_split_custom_set_from_vertices(self.n)
        ob = bpy.data.objects.new(name, me)
        scene.collection.objects.link(ob)
        tris = sum(len(f) - 2 for f in self.f)
        print(f'  {name}: {tris} triangles, {sum(1 for m in self.m if m == 0)} cards')
        return ob


class Crown:
    """egg-shaped crown between trunk height and tree top"""

    def __init__(self, spec, seed):
        self.z0 = spec['trunk']
        self.z1 = spec['height']
        self.r = spec['crown']
        self.widest = spec.get('widest', 0.42)  # height of the largest radius, 0..1
        self.top = spec.get('top', 2.0)  # exponent of the upper half: 1 cone, 2 dome, 3 flat
        self.seed = seed
        self.core = Vector((0, 0, self.z0 + (self.z1 - self.z0) * self.widest * 0.75))

    def radius(self, z, ang):
        t = (z - self.z0) / (self.z1 - self.z0)
        if t <= 0 or t >= 1:
            return 0.0
        if t < self.widest:
            k = (1 - ((self.widest - t) / self.widest) ** 2.2) ** 0.5
        else:
            k = (1 - ((t - self.widest) / (1 - self.widest)) ** self.top) ** (1 / min(self.top, 2.0))
        # lobes: no real crown is a smooth egg
        lobe = noise.noise(Vector((math.cos(ang) * 1.3 + self.seed * 3.1, math.sin(ang) * 1.3, z * 0.34)))
        return self.r * k * (1 + 0.34 * lobe)

    def rel(self, p):
        """0 at the axis, 1 at the outline"""
        r = self.radius(min(max(p.z, self.z0 + 0.05), self.z1 - 0.05), math.atan2(p.y, p.x))
        return math.hypot(p.x, p.y) / max(r, 0.3)

    def outward(self, p):
        d = p - self.core
        d.z *= self.r / (self.z1 - self.core.z) * 1.15
        return (d.normalized() + UP * 0.18).normalized()

    def openness(self, p):
        t = max(0.0, min(1.0, (p.z - self.z0) / (self.z1 - self.z0)))
        depth = max(min(1.0, self.rel(p)) ** 2, max(0.0, t * 2.2 - 1.2) ** 2)
        if p.z < self.z0:
            return 0.62
        return 0.42 + 0.58 * depth * (0.62 + 0.38 * t)


def grow(spec, crown, rnd):
    """space colonization → nodes [position, parent]"""
    attract = []
    while len(attract) < spec['points']:
        z = rnd.uniform(crown.z0, crown.z1)
        a = rnd.uniform(0, 2 * math.pi)
        r = crown.r * 1.3 * math.sqrt(rnd.random())
        edge = crown.radius(z, a)
        if r > edge or (r < edge * 0.45 and rnd.random() < 0.75):
            continue
        p = Vector((math.cos(a) * r, math.sin(a) * r, z))
        # gaps between the boughs let the sky through
        if noise.noise(p * 0.55 + Vector((crown.seed * 7.7, 0, 0))) < -0.12:
            continue
        attract.append(p)

    step = spec.get('step', 0.5)
    nodes = [[Vector((0, 0, 0.0)), -1]]
    lean = Vector((rnd.uniform(-0.03, 0.03), rnd.uniform(-0.03, 0.03), 1))
    trunk_top = crown.z0 + (crown.z1 - crown.z0) * spec.get('leader', 0.3)
    while nodes[-1][0].z < trunk_top:
        lean = (lean + Vector((rnd.gauss(0, 0.05), rnd.gauss(0, 0.05), 0.1))).normalized()
        nodes.append([nodes[-1][0] + lean * step, len(nodes) - 1])
    kill = step * 1.5
    for _ in range(90):
        if not attract:
            break
        tree = KDTree(len(nodes))
        for i, (p, _q) in enumerate(nodes):
            # branches start above head height
            tree.insert(p if p.z > crown.z0 * 0.85 else Vector((0, 0, -99)), i)
        tree.balance()
        pull = {}
        rest = []
        for a in attract:
            _co, i, dist = tree.find(a)
            if dist < kill:
                continue
            rest.append(a)
            pull.setdefault(i, Vector()).__iadd__((a - nodes[i][0]).normalized())
        attract = rest
        added = 0
        for i, d in pull.items():
            if d.length < 0.05:
                continue
            d = (d.normalized() + Vector((rnd.gauss(0, 0.12), rnd.gauss(0, 0.12), spec.get('lift', 0.12)))).normalized()
            q = nodes[i][0] + d * step
            if tree.find(q)[2] < step * 0.45:
                continue
            nodes.append([q, i])
            added += 1
        if not added:
            break
    return nodes


def skeleton(nodes, girth):
    """pipe model radii and the chains from thick to thin"""
    kids = [[] for _ in nodes]
    for i, (_p, q) in enumerate(nodes):
        if q >= 0:
            kids[q].append(i)
    area = [0.0] * len(nodes)
    for i in range(len(nodes) - 1, -1, -1):
        area[i] = sum(area[k] for k in kids[i]) if kids[i] else 1.0
    radius = [max(0.012, girth * (a / area[0]) ** 0.46) for a in area]
    chains = []
    stack = [(0, None)]
    while stack:
        i, start = stack.pop()
        chain = [start] if start is not None else []
        while True:
            chain.append(i)
            order = sorted(kids[i], key=lambda k: -area[k])
            for k in order[1:]:
                stack.append((k, i))
            if not order:
                break
            i = order[0]
        chains.append(chain)
    return kids, area, radius, chains


def wood(b, nodes, radius, chains, crown, girth, segs, thinnest, skip):
    for c, chain in enumerate(chains):
        keep = [k for k, i in enumerate(chain) if radius[i] >= thinnest or k == 0]
        if len(keep) < 2:
            continue
        chain = chain[: keep[-1] + 1]
        picked = chain[::skip] + ([chain[-1]] if (len(chain) - 1) % skip else [])
        pts = [nodes[i][0].copy() for i in picked]
        # a side branch starts with its own thickness, not that of its parent
        radii = [radius[i] for i in picked]
        if c > 0:
            radii[0] = min(radii[0], radius[chain[1]] * 1.15)
        else:
            pts[0:1] = [Vector((0, 0, -0.35)), Vector((0, 0, 0.12)), Vector((0, 0, 0.5))]
            radii[0:1] = [girth * 1.75, girth * 1.35, girth * 1.04]
        if len(pts) < 2:
            continue
        n = max(3, round(segs * min(1.0, (radii[0] / girth) ** 0.75)))
        b.tube(pts, radii, n, crown.openness)


def deciduous(name, spec, seed):
    rnd = random.Random(seed)
    crown = Crown(spec, seed)
    nodes = grow(spec, crown, rnd)
    girth = spec['girth']
    kids, area, radius, chains = skeleton(nodes, girth)
    tile = spec.get('tile', 0)
    size = spec.get('card', 1.25)

    near = Builder()
    wood(near, nodes, radius, chains, crown, girth, 8, girth * 0.11, 1)
    ends = [i for i in range(len(nodes)) if nodes[i][0].z > crown.z0 and area[i] <= 8]
    rnd.shuffle(ends)
    # twig ends first, then along the thin branches
    ends.sort(key=lambda i: len(kids[i]) > 0)
    for k in range(spec['cards']):
        i = ends[k % len(ends)]
        p, q = nodes[i]
        d = (p - nodes[q][0]).normalized()
        out = crown.outward(p)
        axis = (d * 0.7 + out * 0.5 + Vector((rnd.gauss(0, 0.45), rnd.gauss(0, 0.45), rnd.gauss(0, 0.35) - spec.get('droop', 0.1)))).normalized()
        face = (Quaternion(axis, rnd.uniform(0, 2 * math.pi)) @ axis.orthogonal() + out * 0.5).normalized()
        s = size * rnd.uniform(0.75, 1.2)
        near.card(tile, p - axis * s * rnd.uniform(0.15, 0.6), axis, face, s, crown)

    far = Builder()
    wood(far, nodes, radius, chains, crown, girth, 4, girth * 0.34, 4)
    # spread the big cards evenly over the leaves
    pts = [nodes[i][0] for i in ends]
    picks = [max(pts, key=lambda p: p.z)]
    while len(picks) < spec['far_cards']:
        picks.append(max(pts, key=lambda p: min((p - q).length for q in picks)))
    for p in picks:
        out = crown.outward(p)
        c = p.lerp(crown.core, 0.1)
        s = spec['far_size'] * rnd.uniform(0.85, 1.15)
        for turn in (0.35, 0.35 + math.pi / 2):
            axis = Quaternion(out, rnd.uniform(0, 6.28)) @ out.orthogonal().normalized()
            face = (Quaternion(axis, turn) @ out).normalized()
            far.card(3, c, axis, face, s, crown, centered=True)

    # beyond a few hundred meters: a handful of cards and a stick
    speck = Builder()
    speck.tube([Vector((0, 0, -0.3)), Vector((0, 0, crown.core.z))], [girth * 1.2, girth * 0.8], 3, crown.openness)
    for p in picks[: max(5, spec['far_cards'] // 4)]:
        out = crown.outward(p)
        s = spec['far_size'] * 1.5 * rnd.uniform(0.9, 1.1)
        axis = Quaternion(out, rnd.uniform(0, 6.28)) @ out.orthogonal().normalized()
        for turn in (0.3, 0.3 + math.pi / 2):
            face = (Quaternion(axis, turn) @ out).normalized()
            speck.card(3, p.lerp(crown.core, 0.3), axis, face, s, crown, centered=True)
    return near.build(name), far.build(name + '_lod1'), speck.build(name + '_lod2')


class Cone(Crown):
    def radius(self, z, ang):
        t = (z - self.z0) / (self.z1 - self.z0)
        return self.r * max(0.02, 1 - t)

    def outward(self, p):
        return (Vector((p.x, p.y, 0)).normalized() + UP * 0.55).normalized()


def conifer(name, spec, seed):
    rnd = random.Random(seed)
    crown = Cone(spec, seed)
    H, girth = spec['height'], spec['girth']
    out = []
    for level in (0, 1, 2):
        far = level > 0
        b = Builder()
        n = 4 if far else 8
        b.tube([Vector((0, 0, z)) for z in (-0.35, 0.5, H * 0.5, H - 0.4)], [girth * 1.5, girth, girth * 0.55, 0.02], n, crown.openness)
        whorls = (spec['whorls'], spec['far_whorls'], spec['far_whorls'] // 2 + 1)[level]
        for w in range(whorls):
            t = (w + 0.5) / whorls
            z = crown.z0 + (H - crown.z0) * (t ** 0.92)
            r = crown.radius(z, 0) * rnd.uniform(0.9, 1.12)
            count = max(3, round((9, 5, 4)[level] * (1 - 0.55 * t)))
            turn = rnd.uniform(0, 6.28)
            for i in range(count):
                a = turn + i / count * 2 * math.pi + rnd.gauss(0, 0.12)
                # boughs sag further down the tree, their tips rise again
                slope = -0.42 + 0.75 * t + 0.8 * t ** 6 + rnd.gauss(0, 0.07)
                axis = Vector((math.cos(a), math.sin(a), slope)).normalized()
                L = max(0.62, r * rnd.uniform(0.92, 1.1)) * (1.0, 1.12, 1.3)[level]
                face = Quaternion(axis, rnd.gauss(0, 0.35)) @ (UP - axis * axis.z)
                base = Vector((0, 0, z)) + axis * 0.05
                b.card(2, base, axis, face, L, crown)
                if not far:
                    # a hanging second layer gives the bough some body from the side
                    b.card(2, base - UP * 0.05, axis, Quaternion(axis, rnd.choice((-1, 1)) * rnd.uniform(0.9, 1.4)) @ face, L * 0.86, crown)
        # leader shoot
        for i in range(2):
            face = Vector((math.cos(i * 1.57), math.sin(i * 1.57), 0))
            b.card(2, Vector((0, 0, H - 0.75)), UP, face, 0.8, crown)
        out.append(b.build(name + ('', '_lod1', '_lod2')[level]))
    return tuple(out)


# heights in meters; the app scales instances around these
SPECS = {
    # broad street tree (linden, maple, plane)
    'tree_round': dict(height=11.5, trunk=2.9, girth=0.24, crown=4.4, points=620, cards=1050, far_cards=38, far_size=3.5, widest=0.4),
    # taller, narrower (ash, hornbeam)
    'tree_tall': dict(height=15.5, trunk=3.4, girth=0.27, crown=3.7, points=680, cards=1150, far_cards=40, far_size=3.4, widest=0.46, leader=0.5, lift=0.22),
    # low and wide (old park oak, chestnut)
    'tree_wide': dict(height=10.5, trunk=2.5, girth=0.36, crown=5.7, points=720, cards=1250, far_cards=44, far_size=3.9, widest=0.38, top=2.4, tile=1, card=1.45, leader=0.14),
    'tree_conifer': dict(height=14.0, trunk=1.3, girth=0.2, crown=3.0, whorls=24, far_whorls=9),
    # poplar, columnar hornbeam and oak
    'tree_column': dict(height=17.0, trunk=1.9, girth=0.24, crown=1.75, points=480, cards=800, far_cards=28, far_size=2.7, widest=0.35, top=1.7, leader=0.75, lift=0.55, card=1.1),
    # young or small-crowned (rowan, cherry, fruit trees)
    'tree_small': dict(height=5.4, trunk=1.7, girth=0.085, crown=1.9, points=240, cards=420, far_cards=14, far_size=1.9, step=0.32, card=0.85),
}

finals = []
for i, (name, spec) in enumerate(SPECS.items()):
    finals += (conifer if 'whorls' in spec else deciduous)(name, spec, 7 + i)

for o in scene.objects:
    o.select_set(o in finals)
bpy.ops.export_scene.gltf(
    filepath=OUT,
    export_format='GLB',
    use_selection=True,
    export_vertex_color='ACTIVE',
    export_apply=True,
    export_yup=True,
    export_normals=True,
    export_texcoords=True,
    export_materials='EXPORT',
)
print('wrote', OUT)
