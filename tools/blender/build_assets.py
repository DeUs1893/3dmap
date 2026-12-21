# Procedural asset factory for Würzburg 3D — runs headless in Blender 5.x:
#
#   blender -b --factory-startup --python tools/blender/build_assets.py -- public/models/assets.glb
#
# Builds smooth, low-poly-but-shaped models (cars, van, truck, tram sections,
# street lamps, traffic light) from cross-section cages + subdivision, bakes
# ambient occlusion into vertex colors with Cycles (GPU/OptiX if available)
# and exports one GLB. Material *names* carry the semantics the app reads:
#   Paint (instance color), Glass, GlassLit (lit at night), Head, Tail,
#   IndL, IndR, SigR, SigY, SigG, Display, Lamp, plus plain surfaces.
# Orientation in the GLB: +Z forward, +Y up, origin at the ground center.
import bpy
import bmesh
import math
import sys
import time
from mathutils import Vector, Matrix
from mathutils.bvhtree import BVHTree

ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
OUT = ARGS[0] if ARGS else 'assets.glb'
# optional: "--only name1,name2" builds just those assets (e.g. the player's car
# into its own file: -- public/models/player.glb --only player_body,player_wheel)
ONLY = set(ARGS[ARGS.index('--only') + 1].split(',')) if '--only' in ARGS else None
SAMPLES = 96

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = 'CYCLES'
scene.cycles.samples = SAMPLES
try:
    prefs = bpy.context.preferences.addons['cycles'].preferences
    for kind in ('OPTIX', 'CUDA'):
        try:
            prefs.compute_device_type = kind
            prefs.get_devices()
            gpus = [d for d in prefs.devices if d.type == kind]
            if gpus:
                for d in prefs.devices:
                    d.use = d.type == kind
                scene.cycles.device = 'GPU'
                print('bake device:', kind, gpus[0].name)
                break
        except Exception:
            pass
except Exception as e:
    print('GPU setup failed, baking on CPU:', e)

# ---------------------------------------------------------------------------
# materials
# ---------------------------------------------------------------------------
MATS = {}


def material(name, color, rough=0.5, metal=0.0):
    if name in MATS:
        return MATS[name]
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    bsdf = m.node_tree.nodes.get('Principled BSDF')
    bsdf.inputs['Base Color'].default_value = (*color, 1.0)
    bsdf.inputs['Roughness'].default_value = rough
    bsdf.inputs['Metallic'].default_value = metal
    MATS[name] = m
    return m


def srgb(h):
    def c(v):
        v /= 255.0
        return v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4
    return (c((h >> 16) & 255), c((h >> 8) & 255), c(h & 255))


material('Paint', (1, 1, 1), 0.32, 0.35)
material('Glass', srgb(0x1b2430), 0.08, 0.2)
material('GlassLit', srgb(0x1b2430), 0.08, 0.2)
material('Trim', srgb(0x1e1f22), 0.6)
material('Well', srgb(0x0c0c0d), 0.9)
material('Rubber', srgb(0x1a1a1b), 0.85)
material('Rim', srgb(0x9aa0a6), 0.3, 0.9)
material('Chrome', srgb(0xc9ccd0), 0.2, 1.0)
material('Head', srgb(0xe6edf5), 0.1, 0.4)
material('Tail', srgb(0x7a0d0d), 0.3)
material('IndL', srgb(0xb07818), 0.3)
material('IndR', srgb(0xb07818), 0.3)
material('Plate', srgb(0xe8e8e2), 0.5)
material('Body2', srgb(0xe2e2dc), 0.55)  # fixed white (truck box, tram body)
material('Door', srgb(0x55595e), 0.45, 0.3)
material('Roof', srgb(0x9ea3a8), 0.6, 0.3)
material('Display', srgb(0x111111), 0.4)
material('Iron', srgb(0x23292a), 0.55, 0.6)
material('Steel', srgb(0x8e9399), 0.45, 0.7)
material('Lamp', srgb(0xf3ead2), 0.2)
material('SigR', srgb(0x2a0808), 0.3)
material('SigY', srgb(0x2a1e05), 0.3)
material('SigG', srgb(0x062a12), 0.3)
material('SigHousing', srgb(0x1c1e21), 0.6)
material('SignRed', srgb(0xc21a1a), 0.45)
material('SignWhite', srgb(0xf2f2ee), 0.45)
material('SignYellow', srgb(0xf2c81e), 0.45)
material('SignGreen', srgb(0x1f7a3a), 0.45)
material('SignBack', srgb(0x8d9297), 0.5, 0.6)
material('Wood', srgb(0x7a5a3a), 0.8)
material('Concrete', srgb(0x8c8a84), 0.9)


# ---------------------------------------------------------------------------
# geometry helpers
# ---------------------------------------------------------------------------
def new_object(name, bm):
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    ob = bpy.data.objects.new(name, me)
    scene.collection.objects.link(ob)
    return ob


def set_mats(ob, names):
    for n in names:
        ob.data.materials.append(MATS[n])


def mat_index(ob, name):
    for i, m in enumerate(ob.data.materials):
        if m.name == name:
            return i
    ob.data.materials.append(MATS[name])
    return len(ob.data.materials) - 1


def apply_modifiers(ob):
    bpy.context.view_layer.objects.active = ob
    for o in scene.objects:
        o.select_set(o == ob)
    for m in list(ob.modifiers):
        bpy.ops.object.modifier_apply(modifier=m.name)


def car_ring(sec):
    """car cross-section ring (y, z): bottom center, left side, roof center, right side.
    Face k connects ring[k] → ring[k+1]:
      0,1,14,15 underbody/rocker · 2,3,12,13 doors · 4,5,10,11 side glass · 6..9 roof
    """
    z0, zb, zr = sec['z0'], sec['zb'], max(sec['zr'], sec['zb'] + 0.02)
    w, wr, wb = sec['w'], sec['wr'], sec.get('wb', sec['w'] * 0.94)
    side = [
        (wb, z0),
        (w, z0 + 0.14),
        (w, zb - 0.06),
        (w * 0.99, zb),
        ((w + wr) / 2 + 0.015, (zb + zr) / 2),
        (wr, zr - 0.04),
        (wr * 0.55, zr),
    ]
    return [(0.0, z0)] + side + [(0.0, zr + 0.008)] + [(-y, z) for (y, z) in reversed(side)]


def car_face_mat(span, k):
    if k in (0, 1, 14, 15):
        return 'Trim'
    side_glass = k in (4, 5, 10, 11)
    top = 4 <= k <= 11
    if span in ('cabin',) and side_glass:
        return 'Glass'
    if span in ('windshield', 'rearglass') and top:
        return 'Glass'
    if span == 'front':
        if k in (3, 12):
            return 'Head'
        if k == 2:
            return 'IndL'
        if k == 13:
            return 'IndR'
    if span == 'rear' and k in (3, 12):
        return 'Tail'
    return 'Paint'


TRAM_Z = dict(skirt=0.62, s0=1.05, s1=1.22, w0=1.36, w1=2.6, re=2.95)


def tram_ring(sec, Z=TRAM_Z):
    """tram cross-section: k 1/16 skirt, 3/14 line stripe, 5/12 window band, 8/9 roof"""
    z0, zr, w, wr, wb = sec['z0'], sec['zr'], sec['w'], sec['wr'], sec.get('wb', sec['w'] * 0.96)
    side = [
        (wb, z0),
        (w, Z['skirt']),
        (w, Z['s0']),
        (w, Z['s1']),
        (w, Z['w0']),
        (w * 0.985, Z['w1']),
        (w * 0.95, min(Z['re'], zr - 0.12)),
        (wr, zr),
    ]
    return [(0.0, z0)] + side + [(0.0, zr + 0.02)] + [(-y, z) for (y, z) in reversed(side)]


def tram_face_mat(span, k):
    if k in (0, 1, 16, 17):
        return 'Trim'
    if k in (3, 14):
        return 'Paint'
    if k in (8, 9):
        return 'Roof'
    win = k in (5, 12)
    lower = k in (2, 4, 13, 15)
    if span == 'window':
        return 'GlassLit' if win else 'Body2'
    if span == 'door':
        return 'Glass' if win else ('Door' if lower else 'Body2')
    if span == 'screen':
        return 'Glass' if 5 <= k <= 12 else 'Body2'
    return 'Body2'


def loft(name, sections, ring_fn=car_ring, face_mat=car_face_mat, subdiv=1, cap_mats=('Paint', 'Paint'), close=0.22):
    """tube through cross-sections along +X; materials are assigned on the coarse
    cage (span type × ring face) *before* subdivision, so boundaries come out as
    clean rounded lines instead of jagged face steps"""
    bm = bmesh.new()
    rings = []
    for sec in sections:
        ring = [bm.verts.new((sec['x'], y, z)) for (y, z) in ring_fn(sec)]
        rings.append(ring)
    n = len(rings[0])
    names = []
    face_names = []
    spans = [s.get('span', 'body') for s in sections[:-1]]
    if close:
        # shrink the ends into small closing rings: the nose/tail surfaces are
        # then regular quads with per-face materials instead of one big n-gon
        def shrunk(ring, dx):
            cy = sum(v.co.y for v in ring) / len(ring)
            cz = sum(v.co.z for v in ring) / len(ring)
            return [bm.verts.new((v.co.x + dx, cy + (v.co.y - cy) * close, cz + (v.co.z - cz) * close)) for v in ring]
        rings.insert(0, shrunk(rings[0], -0.03))
        rings.append(shrunk(rings[-1], 0.03))
        spans = [sections[0].get('cap', 'tail')] + spans + [sections[-1].get('span', 'nose')]
    for si, (a, b) in enumerate(zip(rings, rings[1:])):
        span = spans[si]
        for k in range(n):
            j = (k + 1) % n
            f = bm.faces.new((a[k], a[j], b[j], b[k]))
            face_names.append((f, face_mat(span, k)))
    face_names.append((bm.faces.new(list(reversed(rings[0]))), cap_mats[0]))
    face_names.append((bm.faces.new(rings[-1]), cap_mats[1]))
    for _, nm in face_names:
        if nm not in names:
            names.append(nm)
    for f, nm in face_names:
        f.material_index = names.index(nm)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    ob = new_object(name, bm)
    set_mats(ob, names)
    if subdiv:
        m = ob.modifiers.new('sub', 'SUBSURF')
        m.levels = subdiv
        m.render_levels = subdiv
        apply_modifiers(ob)
    return ob


def interp(sections, x, key):
    xs = [s['x'] for s in sections]
    if x <= xs[0]:
        return sections[0][key]
    for a, b in zip(sections, sections[1:]):
        if a['x'] <= x <= b['x']:
            t = (x - a['x']) / max(1e-6, b['x'] - a['x'])
            return a[key] + (b[key] - a[key]) * t
    return sections[-1][key]



def box(name, size, loc, mat, bevel=0.0, segs=2):
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    for v in bm.verts:
        v.co = Vector((v.co.x * size[0], v.co.y * size[1], v.co.z * size[2])) + Vector(loc)
    ob = new_object(name, bm)
    set_mats(ob, [mat])
    if bevel > 0:
        m = ob.modifiers.new('bev', 'BEVEL')
        m.width = bevel
        m.segments = segs
        m.limit_method = 'NONE'
        apply_modifiers(ob)
    return ob


def cylinder(name, r, depth, loc, mat, segs=20, axis='Y', cap=True):
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=cap, cap_tris=False, segments=segs, radius1=r, radius2=r, depth=depth)
    rot = {'X': Matrix.Rotation(math.pi / 2, 4, 'Y'), 'Y': Matrix.Rotation(math.pi / 2, 4, 'X'), 'Z': Matrix.Identity(4)}[axis]
    bmesh.ops.transform(bm, matrix=rot, verts=bm.verts)
    bmesh.ops.translate(bm, vec=Vector(loc), verts=bm.verts)
    ob = new_object(name, bm)
    set_mats(ob, [mat])
    return ob


def join(objs, name):
    for o in scene.objects:
        o.select_set(False)
    for o in objs:
        o.select_set(True)
    bpy.context.view_layer.objects.active = objs[0]
    bpy.ops.object.join()
    ob = bpy.context.view_layer.objects.active
    ob.name = name
    ob.data.name = name
    return ob


def surface_point(ob, origin, direction):
    """raycast onto a mesh (local coords) → (location, normal)"""
    bm = bmesh.new()
    bm.from_mesh(ob.data)
    tree = BVHTree.FromBMesh(bm)
    bm.free()
    hit = tree.ray_cast(Vector(origin), Vector(direction).normalized())
    return (hit[0], hit[1]) if hit[0] is not None else (Vector(origin), Vector(direction) * -1)


def light_on(body, name, mat, y, z, front, size, inset=0.01):
    """small lamp lens placed onto the body surface at (y, z), front or rear"""
    sx = 30.0 if front else -30.0
    loc, nor = surface_point(body, (sx, y, z), (-sx, 0, 0))
    o = box(name, (0.05, size[0], size[1]), loc + nor * (0.02 - inset), mat, bevel=0.012, segs=1)
    return o


WHEEL_SEGS = [22]


def wheel_set(xs, half_track, r, width, name):
    parts = []
    for i, x in enumerate(xs):
        for s in (-1, 1):
            y = s * half_track
            parts.append(cylinder(f'{name}_t{i}{s}', r, width, (x, y, r), 'Rubber', segs=WHEEL_SEGS[0]))
            parts.append(cylinder(f'{name}_r{i}{s}', r * 0.62, width + 0.012, (x, y, r), 'Rim', segs=max(8, WHEEL_SEGS[0] - 6)))
            parts.append(cylinder(f'{name}_h{i}{s}', r * 0.18, width + 0.03, (x, y, r), 'Chrome', segs=8))
    return parts


# ---------------------------------------------------------------------------
# vehicles
# ---------------------------------------------------------------------------
def S(x, z0, zb, zr, w, wr, span='body', wb=None):
    d = dict(x=x, z0=z0, zb=zb, zr=zr, w=w, wr=wr, span=span)
    if wb is not None:
        d['wb'] = wb
    return d


def car(name, L, W, H, kind, subdiv=2, wheels=True):
    hl = L / 2
    w = W / 2
    z0 = 0.22
    if kind == 'hatch':
        secs = [
            S(-hl, 0.34, 0.82, 0.84, w * 0.86, w * 0.7, 'rear'),
            S(-hl + 0.14, z0, 0.95, 1.08, w * 0.97, w * 0.78, 'rearglass'),
            S(-hl + 0.5, z0, 0.98, H - 0.05, w, w * 0.76, 'pillar'),
            S(-hl + 0.62, z0, 0.99, H - 0.03, w, w * 0.77, 'cabin'),
            S(-0.35, z0, 1.0, H, w, w * 0.78, 'pillar'),
            S(-0.25, z0, 1.0, H, w, w * 0.78, 'cabin'),
            S(0.5, z0, 1.0, H - 0.04, w, w * 0.77, 'windshield'),
            S(1.2, z0, 0.98, 1.0, w * 0.99, w * 0.88, 'hood'),
            S(hl - 0.32, z0, 0.84, 0.86, w * 0.97, w * 0.88, 'front'),
            S(hl, 0.32, 0.66, 0.68, w * 0.84, w * 0.7),
        ]
    elif kind == 'sedan':
        secs = [
            S(-hl, 0.34, 0.8, 0.82, w * 0.85, w * 0.7, 'rear'),
            S(-hl + 0.3, z0, 0.98, 1.0, w * 0.98, w * 0.88, 'trunk'),
            S(-hl + 0.85, z0, 1.0, 1.06, w, w * 0.86, 'rearglass'),
            S(-0.75, z0, 1.01, H, w, w * 0.77, 'cabin'),
            S(-0.2, z0, 1.01, H, w, w * 0.77, 'pillar'),
            S(-0.1, z0, 1.01, H, w, w * 0.77, 'cabin'),
            S(0.45, z0, 1.01, H - 0.02, w, w * 0.77, 'windshield'),
            S(1.2, z0, 0.99, 1.01, w * 0.99, w * 0.88, 'hood'),
            S(hl - 0.38, z0, 0.84, 0.86, w * 0.97, w * 0.88, 'front'),
            S(hl, 0.32, 0.66, 0.68, w * 0.84, w * 0.7),
        ]
    else:  # suv
        zs = 0.3
        secs = [
            S(-hl, 0.42, 1.0, 1.02, w * 0.9, w * 0.75, 'rear'),
            S(-hl + 0.12, zs, 1.1, H - 0.1, w * 0.98, w * 0.8, 'rearglass'),
            S(-hl + 0.42, zs, 1.12, H - 0.02, w, w * 0.82, 'pillar'),
            S(-hl + 0.56, zs, 1.12, H - 0.01, w, w * 0.82, 'cabin'),
            S(-0.2, zs, 1.12, H, w, w * 0.82, 'pillar'),
            S(-0.1, zs, 1.12, H, w, w * 0.82, 'cabin'),
            S(0.55, zs, 1.12, H - 0.02, w, w * 0.82, 'windshield'),
            S(1.2, zs, 1.1, 1.15, w, w * 0.9, 'hood'),
            S(hl - 0.3, zs, 1.0, 1.02, w * 0.98, w * 0.9, 'front'),
            S(hl, 0.38, 0.8, 0.82, w * 0.88, w * 0.75),
        ]
    body = loft(name + '_body', secs, subdiv=subdiv)
    wheel_x = [-L * 0.32, L * 0.31]
    r = 0.33 if kind != 'suv' else 0.37
    parts = [body]
    if wheels:
        parts += wheel_set(wheel_x, w - 0.12, r, 0.22, name)
    for wx in wheel_x:
        parts += arch(name, wx, w, r)
    for s in (-1, 1):
        zb = interp(secs, 1.0, 'zb')
        parts.append(box(f'{name}_m{s}', (0.1, 0.17, 0.1), (0.98, s * (w + 0.05), zb + 0.08), 'Paint', bevel=0.02))
        parts.append(light_on(body, f'{name}_ir{s}', 'IndR' if s < 0 else 'IndL', s * w * 0.55, 0.88 if kind != 'suv' else 1.0, False, (0.08, 0.08)))
    grille_z = 0.48 if kind != 'suv' else 0.62
    parts.append(light_on(body, f'{name}_gr', 'Trim', 0, grille_z, True, (0.9, 0.16), inset=0.0))
    parts.append(light_on(body, f'{name}_pf', 'Plate', 0, grille_z - 0.13, True, (0.5, 0.11), inset=-0.01))
    parts.append(light_on(body, f'{name}_pr', 'Plate', 0, 0.62 if kind != 'suv' else 0.78, False, (0.5, 0.11), inset=0.0))
    return join(parts, name)


def player_wheel(name, r=0.33, width=0.24):
    """a single wheel around the origin (axis = Y) with spokes, so its spin shows"""
    parts = [
        cylinder(name + '_tire', r, width, (0, 0, 0), 'Rubber', segs=28),
        cylinder(name + '_barrel', r * 0.7, width + 0.006, (0, 0, 0), 'Well', segs=24),
        cylinder(name + '_lip', r * 0.72, 0.03, (0, width / 2, 0), 'Rim', segs=24),
        cylinder(name + '_hub', r * 0.2, 0.05, (0, width / 2 + 0.005, 0), 'Chrome', segs=12),
    ]
    for i in range(5):
        a = i / 5 * 2 * math.pi
        sp = box(f'{name}_sp{i}', (r * 0.62, 0.035, 0.07), (0, 0, 0), 'Rim', bevel=0.012, segs=1)
        sp.matrix_world = Matrix.Translation((math.cos(a) * r * 0.38, width / 2 - 0.004, math.sin(a) * r * 0.38)) @ Matrix.Rotation(-a, 4, 'Y')
        bpy.context.view_layer.update()
        parts.append(sp)
    ob = join(parts, name)
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    return ob


def arch(name, x, w, r):
    """dark fender liner half-ring so the body reads as having wheel arches"""
    bm = bmesh.new()
    segs = 12
    outer = r + 0.07
    verts = []
    for s in (-1, 1):
        y = s * (w + 0.004)
        ring = []
        for i in range(segs + 1):
            a = math.pi * i / segs
            ring.append((bm.verts.new((x + math.cos(a) * outer, y, r + math.sin(a) * outer)),
                         bm.verts.new((x + math.cos(a) * (outer - 0.06), y, r + math.sin(a) * (outer - 0.06)))))
        for i in range(segs):
            a0, b0 = ring[i]
            a1, b1 = ring[i + 1]
            bm.faces.new((a0, a1, b1, b0))
        verts.append(ring)
    ob = new_object(name + f'_arch{x:.1f}', bm)
    set_mats(ob, ['Well'])
    return [ob]


def van(name, subdiv=2):
    L, W = 5.3, 2.0
    hl = L / 2
    w = W / 2
    secs = [
        S(-hl, 0.36, 2.22, 2.3, w * 0.97, w * 0.93, 'rear'),
        S(-hl + 0.1, 0.3, 2.28, 2.42, w, w * 0.95, 'body'),
        S(1.0, 0.3, 2.28, 2.42, w, w * 0.95, 'cabin'),
        S(1.55, 0.3, 1.25, 2.3, w * 0.99, w * 0.92, 'windshield'),
        S(2.05, 0.3, 1.05, 1.1, w * 0.97, w * 0.88, 'hood'),
        S(hl - 0.2, 0.3, 0.98, 1.02, w * 0.96, w * 0.88, 'front'),
        S(hl, 0.36, 0.8, 0.84, w * 0.88, w * 0.78),
    ]
    body = loft(name + '_body', secs, subdiv=subdiv)
    wheel_x = [-1.6, 1.75]
    r = 0.36
    parts = [body] + wheel_set(wheel_x, w - 0.14, r, 0.24, name)
    for wx in wheel_x:
        parts += arch(name, wx, w, r)
    for s in (-1, 1):
        parts.append(box(f'{name}_tl{s}', (0.05, 0.14, 0.34), (-hl - 0.0, s * w * 0.9, 1.0), 'Tail'))
        parts.append(box(f'{name}_m{s}', (0.12, 0.2, 0.26), (1.55, s * (w + 0.08), 1.85), 'Trim', bevel=0.02))
    parts.append(light_on(body, f'{name}_gr', 'Trim', 0, 0.62, True, (1.1, 0.22), inset=0.0))
    parts.append(light_on(body, f'{name}_pr', 'Plate', 0, 0.62, False, (0.5, 0.11), inset=0.0))
    return join(parts, name)


def truck(name, subdiv=2):
    L, W = 9.0, 2.45
    hl = L / 2
    w = W / 2
    cab = loft(name + '_cab', [
        S(hl - 2.2, 0.55, 2.95, 3.0, w, w * 0.97, 'cabin'),
        S(hl - 0.42, 0.55, 2.95, 3.0, w, w * 0.96, 'windshield'),
        S(hl - 0.06, 0.6, 1.55, 2.9, w * 0.97, w * 0.92, 'front'),
        S(hl, 0.65, 1.1, 1.15, w * 0.92, w * 0.85),
    ], subdiv=subdiv)
    parts = [cab]
    parts.append(box(name + '_box', (L - 2.5, W, 2.75), (-1.2, 0, 2.15), 'Body2', bevel=0.05))
    parts.append(box(name + '_chassis', (L - 0.6, W - 0.3, 0.35), (0, 0, 0.62), 'Trim', bevel=0.02))
    parts.append(box(name + '_bumper', (0.22, W, 0.32), (hl - 0.05, 0, 0.7), 'Trim', bevel=0.03))
    parts += wheel_set([hl - 1.3, -hl + 2.2, -hl + 1.0], w - 0.2, 0.5, 0.32, name)
    for s in (-1, 1):
        parts.append(box(f'{name}_tl{s}', (0.05, 0.36, 0.14), (-hl + 0.04, s * w * 0.75, 0.95), 'Tail'))
        parts.append(box(f'{name}_ir{s}', (0.05, 0.1, 0.1), (-hl + 0.04, s * w * 0.95, 0.95), 'IndR' if s < 0 else 'IndL'))
        parts.append(box(f'{name}_m{s}', (0.12, 0.12, 0.42), (hl - 0.5, s * (w + 0.12), 2.2), 'Trim', bevel=0.02))
    return join(parts, name)


# ---------------------------------------------------------------------------
# tram (GT-N style articulated sections, 10.2 m)
# ---------------------------------------------------------------------------
TRAM_SEC = 10.2


def tram_section(name, cab):
    hl = TRAM_SEC / 2
    w = 1.2
    prof = dict(z0=0.36, zb=1.3, zr=3.18, w=w, wr=w * 0.88, wb=w * 0.96)

    def T(x, span, **over):
        d = dict(prof)
        d.update(over)
        d['x'] = x
        d['span'] = span
        return d

    # window rhythm: pillar | window … with doors at fixed places
    doors = [-2.9, 1.4] if cab else [-2.6, 2.6]
    xs = []
    x = -hl
    end = hl - (1.25 if cab else 0)
    secs = [T(-hl, 'body'), T(-hl + 0.25, 'pillar')]
    x = -hl + 0.35
    while x < end - 0.4:
        d = next((d for d in doors if d - 0.7 <= x + 0.6 and x < d + 0.7), None)
        if d is not None and x <= d - 0.6:
            secs.append(T(d - 0.65, 'door'))
            secs.append(T(d + 0.65, 'pillar'))
            x = d + 0.77
            secs.append(T(x, 'window'))
            continue
        nxt = min(x + 1.05, end - 0.15)
        secs.append(T(x, 'window'))
        secs.append(T(nxt, 'pillar'))
        x = nxt + 0.12
    secs = [s for s in secs if s['x'] < end - 0.05]
    secs.sort(key=lambda s: s['x'])
    if cab:
        secs += [
            T(end, 'screen'),
            T(hl - 0.5, 'screen', z0=0.4, zr=3.1, wr=w * 0.84, wb=w * 0.93),
            T(hl, 'screen', z0=0.48, zr=2.9, w=w * 0.9, wr=w * 0.68, wb=w * 0.84),
        ]
    else:
        secs += [T(hl - 0.25, 'body'), T(hl, 'body')]
    # dedupe stations closer than 4 cm
    clean = []
    for s_ in secs:
        if not clean or s_['x'] - clean[-1]['x'] > 0.04:
            clean.append(s_)
    body = loft(name + '_body', clean, ring_fn=tram_ring, face_mat=tram_face_mat, subdiv=1, cap_mats=('Body2', 'Body2'))
    parts = [body]
    parts.append(box(name + '_roofbox', (TRAM_SEC * 0.45, 1.5, 0.3), (0, 0, 3.32), 'Roof', bevel=0.05))
    for z in (-hl + 1.6, hl - 1.6):
        parts.append(box(f'{name}_bogie{z:.0f}', (1.9, 2.1, 0.42), (z, 0, 0.4), 'Trim', bevel=0.04))
    if cab:
        for s in (-1, 1):
            parts.append(light_on(body, f'{name}_hl{s}', 'Head', s * 0.74, 0.98, True, (0.26, 0.13)))
            parts.append(light_on(body, f'{name}_tl{s}', 'Tail', s * 0.95, 1.12, True, (0.12, 0.1)))
        parts.append(light_on(body, f'{name}_disp', 'Display', 0, 2.82, True, (1.4, 0.2)))
    else:
        arm1 = box(name + '_pa1', (0.06, 0.06, 1.1), (0.0, 0, 3.85), 'Steel')
        arm1.rotation_euler = (0, math.radians(35), 0)
        arm2 = box(name + '_pa2', (0.06, 0.06, 1.1), (0.55, 0, 3.85), 'Steel')
        arm2.rotation_euler = (0, math.radians(-35), 0)
        bow = box(name + '_bow', (0.12, 1.7, 0.05), (0.25, 0, 4.3), 'Steel')
        parts += [arm1, arm2, bow]
        for o in (arm1, arm2):
            bpy.context.view_layer.objects.active = o
            for x_ in scene.objects:
                x_.select_set(x_ == o)
            bpy.ops.object.transform_apply(location=False, rotation=True, scale=False)
    return join(parts, name)


# ---------------------------------------------------------------------------
# city bus (12 m low-floor solo bus; body color = livery via instance paint)
# ---------------------------------------------------------------------------
BUS_L = 12.0
BUS_Z = dict(skirt=0.42, s0=0.86, s1=0.96, w0=1.06, w1=2.62, re=2.88)


def bus_face_mat(span, k):
    if span in ('nose', 'tail'):
        return 'Paint'  # closing faces; windshield and rear window are separate panes
    if k in (0, 1, 16, 17):
        return 'Trim'
    if k in (8, 9):
        return 'Roof'
    win = k in (5, 12)
    lower = k in (2, 3, 4, 13, 14, 15)
    if span == 'window':
        return 'GlassLit' if win else 'Paint'
    if span == 'door':
        return 'Glass' if win else ('Door' if lower else 'Paint')
    return 'Paint'


def bus(name, subdiv=1):
    hl = BUS_L / 2
    w = 1.275
    prof = dict(z0=0.32, zb=1.0, zr=3.0, w=w, wr=w * 0.9, wb=w * 0.95)

    def B(x, span, **over):
        d = dict(prof)
        d.update(over)
        d['x'] = x
        d['span'] = span
        return d

    front_axle, rear_axle = hl - 2.7, -hl + 3.4
    doors = [(hl - 1.5, 0.6), (0.3, 0.65)]  # center, half width
    secs = [B(-hl, 'body', z0=0.36, zr=2.94, w=w * 0.97, wr=w * 0.86, cap='tail'), B(-hl + 0.3, 'pillar')]
    x = -hl + 0.42
    end = hl - 0.4
    while x < end - 0.3:
        d = next(((c, h) for c, h in doors if x < c + h and x + 1.3 > c - h), None)
        if d is not None:
            c, h = d
            if x < c - h - 0.1:
                secs.append(B(x, 'window'))
                secs.append(B(c - h - 0.1, 'pillar'))
            secs.append(B(c - h, 'door'))
            secs.append(B(c + h, 'pillar'))
            x = c + h + 0.1
            continue
        nxt = min(x + 1.3, end - 0.1)
        secs.append(B(x, 'window'))
        secs.append(B(nxt, 'pillar'))
        x = nxt + 0.1
    secs += [
        B(end, 'body'),
        B(hl - 0.12, 'body', z0=0.34, zr=2.97, wr=w * 0.88),
        B(hl, 'nose', z0=0.38, zr=2.92, w=w * 0.97, wr=w * 0.84, wb=w * 0.92),
    ]
    clean = []
    for s_ in sorted(secs, key=lambda s: s['x']):
        if not clean or s_['x'] - clean[-1]['x'] > 0.04:
            clean.append(s_)
    body = loft(name + '_body', clean, ring_fn=lambda s: tram_ring(s, BUS_Z), face_mat=bus_face_mat,
                subdiv=subdiv, cap_mats=('Paint', 'Paint'), close=0.3)
    parts = [body]
    parts.append(box(name + '_ac', (2.8, 1.75, 0.26), (-0.9, 0, 3.1), 'Roof', bevel=0.06))
    parts.append(box(name + '_eng', (0.9, 1.9, 0.2), (-hl + 0.7, 0, 3.06), 'Roof', bevel=0.04))
    r = 0.48
    parts += wheel_set([front_axle, rear_axle], w - 0.2, r, 0.3, name)
    for wx in (front_axle, rear_axle):
        parts += arch(name, wx, w, r)
    for s in (-1, 1):
        parts.append(light_on(body, f'{name}_hl{s}', 'Head', s * 0.98, 0.62, True, (0.34, 0.14)))
        parts.append(light_on(body, f'{name}_if{s}', 'IndL' if s > 0 else 'IndR', s * 1.12, 0.62, True, (0.1, 0.12)))
        parts.append(light_on(body, f'{name}_tl{s}', 'Tail', s * 1.04, 1.0, False, (0.16, 0.44)))
        parts.append(light_on(body, f'{name}_ir{s}', 'IndL' if s > 0 else 'IndR', s * 1.04, 1.32, False, (0.14, 0.12)))
        parts.append(box(f'{name}_m{s}', (0.12, 0.08, 0.42), (hl - 0.1, s * (w + 0.3), 2.25), 'Trim', bevel=0.02))
        parts.append(box(f'{name}_ma{s}', (0.06, 0.3, 0.05), (hl - 0.1, s * (w + 0.15), 2.5), 'Trim'))
    parts.append(light_on(body, f'{name}_ws', 'Glass', 0, 1.78, True, (2.32, 1.5), inset=-0.005))
    parts.append(light_on(body, f'{name}_rw', 'Glass', 0, 2.15, False, (1.9, 0.75), inset=-0.005))
    parts.append(light_on(body, f'{name}_disp', 'Display', 0, 2.74, True, (1.8, 0.24), inset=-0.02))
    parts.append(light_on(body, f'{name}_rdisp', 'Display', 0, 2.72, False, (0.7, 0.2)))
    parts.append(light_on(body, f'{name}_pf', 'Plate', 0, 0.48, True, (0.52, 0.11), inset=-0.01))
    return join(parts, name)


# ---------------------------------------------------------------------------
# street furniture
# ---------------------------------------------------------------------------
def lamp_classic(name):
    parts = [
        cylinder(name + '_base', 0.13, 0.5, (0, 0, 0.25), 'Iron', segs=12, axis='Z'),
        cylinder(name + '_pole', 0.055, 3.6, (0, 0, 2.1), 'Iron', segs=10, axis='Z'),
        cylinder(name + '_ring', 0.09, 0.08, (0, 0, 3.92), 'Iron', segs=10, axis='Z'),
    ]
    # lantern: tapered glass body + roof
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=6, radius1=0.16, radius2=0.24, depth=0.55)
    bmesh.ops.translate(bm, vec=Vector((0, 0, 4.25)), verts=bm.verts)
    lan = new_object(name + '_glass', bm)
    set_mats(lan, ['Lamp'])
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=6, radius1=0.3, radius2=0.04, depth=0.28)
    bmesh.ops.translate(bm, vec=Vector((0, 0, 4.66)), verts=bm.verts)
    roof = new_object(name + '_roof', bm)
    set_mats(roof, ['Iron'])
    parts += [lan, roof, cylinder(name + '_finial', 0.03, 0.18, (0, 0, 4.86), 'Iron', segs=6, axis='Z')]
    return join(parts, name)


def lamp_modern(name):
    pole = cylinder(name + '_pole', 0.085, 7.6, (0, 0, 3.8), 'Steel', segs=12, axis='Z')
    arm = box(name + '_arm', (1.2, 0.08, 0.08), (0.55, 0, 7.55), 'Steel')
    head = box(name + '_head', (0.62, 0.28, 0.1), (1.18, 0, 7.5), 'Steel', bevel=0.03)
    lens = box(name + '_lens', (0.5, 0.2, 0.02), (1.18, 0, 7.44), 'Lamp')
    return join([pole, arm, head, lens], name)


def traffic_signal(name):
    parts = [
        cylinder(name + '_pole', 0.06, 3.1, (0, 0, 1.55), 'Steel', segs=10, axis='Z'),
        box(name + '_head', (0.26, 0.34, 0.95), (0.02, 0, 3.0), 'SigHousing', bevel=0.03),
        box(name + '_plate', (0.03, 0.5, 1.1), (-0.12, 0, 3.0), 'SigHousing'),
    ]
    for z, m in ((3.3, 'SigR'), (3.0, 'SigY'), (2.7, 'SigG')):
        parts.append(cylinder(f'{name}_{m}', 0.085, 0.04, (0.16, 0, z), m, segs=14, axis='X'))
        vis = box(f'{name}_v{m}', (0.16, 0.22, 0.02), (0.23, 0, z + 0.11), 'SigHousing')
        parts.append(vis)
    return join(parts, name)


def plate(name, pts, x, thick, mat):
    """flat sign plate: polygon pts (y, z) in the plane x, facing +X"""
    bm = bmesh.new()
    front = [bm.verts.new((x + thick / 2, y, z)) for y, z in pts]
    back = [bm.verts.new((x - thick / 2, y, z)) for y, z in pts]
    bm.faces.new(front)
    bm.faces.new(list(reversed(back)))
    n = len(pts)
    for i in range(n):
        j = (i + 1) % n
        bm.faces.new((front[j], front[i], back[i], back[j]))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    ob = new_object(name, bm)
    set_mats(ob, [mat])
    return ob


def ngon(n, r, cy, cz, rot=0.0):
    return [(cy + math.cos(rot + i / n * 2 * math.pi) * r, cz + math.sin(rot + i / n * 2 * math.pi) * r) for i in range(n)]


def sign_post(name, h=2.9):
    return cylinder(name + '_post', 0.03, h, (-0.04, 0, h / 2), 'Steel', segs=8, axis='Z')


def sign_giveway(name):
    z = 2.45
    return join([
        sign_post(name),
        plate(name + '_b', ngon(3, 0.5, 0, z, -math.pi / 2), 0.0, 0.012, 'SignBack'),
        plate(name + '_r', ngon(3, 0.5, 0, z, -math.pi / 2), 0.009, 0.008, 'SignRed'),
        plate(name + '_w', ngon(3, 0.31, 0, z, -math.pi / 2), 0.016, 0.008, 'SignWhite'),
    ], name)


def sign_stop(name):
    z = 2.45
    return join([
        sign_post(name),
        plate(name + '_b', ngon(8, 0.47, 0, z, math.pi / 8), 0.0, 0.012, 'SignBack'),
        plate(name + '_w', ngon(8, 0.47, 0, z, math.pi / 8), 0.009, 0.008, 'SignWhite'),
        plate(name + '_r', ngon(8, 0.43, 0, z, math.pi / 8), 0.016, 0.008, 'SignRed'),
        plate(name + '_t', [(-0.3, z - 0.07), (0.3, z - 0.07), (0.3, z + 0.07), (-0.3, z + 0.07)], 0.023, 0.006, 'SignWhite'),
    ], name)


def bus_shelter(name):
    """glass shelter with a bench, a litter bin and the stop sign (H); open toward +X"""
    W, D, H = 4.0, 1.5, 2.45
    parts = []
    for y in (-W / 2, 0, W / 2):
        parts.append(box(f'{name}_p{y}', (0.07, 0.07, H), (-D / 2, y, H / 2), 'Iron'))
    for y in (-W / 2, W / 2):
        parts.append(box(f'{name}_f{y}', (0.07, 0.07, H), (D / 2 - 0.2, y, H / 2), 'Iron'))
        parts.append(box(f'{name}_s{y}', (D - 0.25, 0.03, H - 0.75), (-0.1, y, 0.45 + (H - 0.75) / 2), 'Glass'))
    parts.append(box(name + '_back', (0.03, W - 0.1, H - 0.75), (-D / 2, 0, 0.45 + (H - 0.75) / 2), 'Glass'))
    parts.append(box(name + '_roof', (D + 0.5, W + 0.3, 0.09), (0.05, 0, H + 0.04), 'Iron', bevel=0.02))
    parts.append(box(name + '_seat', (0.42, W * 0.6, 0.06), (-D / 2 + 0.36, -W * 0.12, 0.47), 'Wood', bevel=0.012))
    for y in (-W * 0.38, W * 0.14):
        parts.append(box(f'{name}_leg{y}', (0.36, 0.05, 0.44), (-D / 2 + 0.36, y, 0.22), 'Iron'))
    parts.append(cylinder(name + '_bin', 0.19, 0.75, (-D / 2 + 0.3, W * 0.36, 0.5), 'Steel', segs=12, axis='Z'))
    parts.append(box(name + '_slab', (D + 0.6, W + 0.5, 0.06), (0, 0, 0.0), 'Concrete'))
    # stop sign: green H on a yellow disc with a green rim
    sy = W / 2 + 0.55
    z = 2.6
    parts.append(cylinder(name + '_sp', 0.035, 3.0, (D / 2 - 0.2, sy, 1.5), 'Steel', segs=8, axis='Z'))
    for sx, tag in ((1, 'a'), (-1, 'b')):
        x0 = D / 2 - 0.2 + sx * 0.05
        parts.append(plate(f'{name}_g{tag}', ngon(20, 0.36, sy, z), x0, 0.01, 'SignGreen'))
        parts.append(plate(f'{name}_y{tag}', ngon(20, 0.3, sy, z), x0 + sx * 0.007, 0.008, 'SignYellow'))
        for yy in (-0.11, 0.11):
            parts.append(plate(f'{name}_h{tag}{yy}', [(sy + yy - 0.035, z - 0.17), (sy + yy + 0.035, z - 0.17), (sy + yy + 0.035, z + 0.17), (sy + yy - 0.035, z + 0.17)], x0 + sx * 0.014, 0.006, 'SignGreen'))
        parts.append(plate(f'{name}_hb{tag}', [(sy - 0.11, z - 0.035), (sy + 0.11, z - 0.035), (sy + 0.11, z + 0.035), (sy - 0.11, z + 0.035)], x0 + sx * 0.014, 0.006, 'SignGreen'))
    return join(parts, name)


# ---------------------------------------------------------------------------
# AO bake + export
# ---------------------------------------------------------------------------
def finalize(ob, forward_x=True, ground=True):
    """bake AO into vertex colors (with a ground plane), then orient for glTF"""
    bpy.context.view_layer.objects.active = ob
    for o in scene.objects:
        o.select_set(o == ob)
    me = ob.data
    for p in me.polygons:
        p.use_smooth = True
    ca = me.color_attributes.new('AO', 'BYTE_COLOR', 'POINT')
    me.color_attributes.active_color = ca
    plane = None
    if ground:
        bpy.ops.mesh.primitive_plane_add(size=40, location=(0, 0, 0))
        plane = bpy.context.active_object
        bpy.context.view_layer.objects.active = ob
        for o in scene.objects:
            o.select_set(o == ob)
    scene.world = scene.world or bpy.data.worlds.new('World')
    t0 = time.time()
    bpy.ops.object.bake(type='AO', target='VERTEX_COLORS')
    print(f'  AO {ob.name}: {len(me.vertices)} verts, {len(me.polygons)} faces, {time.time() - t0:.1f} s')
    if plane:
        bpy.data.objects.remove(plane, do_unlink=True)
    # +X forward (Blender) → -Y → glTF +Z forward
    if forward_x:
        ob.rotation_euler = (0, 0, -math.pi / 2)
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=False)


ASSETS = [
    ('car_hatch', lambda: car('car_hatch', 4.2, 1.78, 1.5, 'hatch'), True),
    ('car_sedan', lambda: car('car_sedan', 4.7, 1.82, 1.45, 'sedan'), True),
    ('car_suv', lambda: car('car_suv', 4.55, 1.88, 1.7, 'suv'), True),
    ('van', lambda: van('van'), True),
    ('truck', lambda: truck('truck'), True),
    ('bus', lambda: bus('bus'), True),
    ('tram_cab', lambda: tram_section('tram_cab', True), True),
    ('tram_mid', lambda: tram_section('tram_mid', False), True),
    ('lamp_classic', lambda: lamp_classic('lamp_classic'), False),
    ('lamp_modern', lambda: lamp_modern('lamp_modern'), False),
    ('signal', lambda: traffic_signal('signal'), True),
    ('sign_giveway', lambda: sign_giveway('sign_giveway'), True),
    ('sign_stop', lambda: sign_stop('sign_stop'), True),
    ('bus_shelter', lambda: bus_shelter('bus_shelter'), True),
    # the player's car: body without wheels + one wheel the app places four times
    ('player_body', lambda: car('player_body', 4.5, 1.84, 1.36, 'sedan', wheels=False), True),
    ('player_wheel', lambda: player_wheel('player_wheel'), True, False),
]


def lod(build):
    def run():
        WHEEL_SEGS[0] = 10
        try:
            return build()
        finally:
            WHEEL_SEGS[0] = 22
    return run


# far LODs: one subdivision level less, coarse wheels
ASSETS += [
    ('car_hatch_lod1', lod(lambda: car('car_hatch_lod1', 4.2, 1.78, 1.5, 'hatch', subdiv=1)), True),
    ('car_sedan_lod1', lod(lambda: car('car_sedan_lod1', 4.7, 1.82, 1.45, 'sedan', subdiv=1)), True),
    ('car_suv_lod1', lod(lambda: car('car_suv_lod1', 4.55, 1.88, 1.7, 'suv', subdiv=1)), True),
    ('van_lod1', lod(lambda: van('van_lod1', subdiv=1)), True),
    ('truck_lod1', lod(lambda: truck('truck_lod1', subdiv=1)), True),
    ('bus_lod1', lod(lambda: bus('bus_lod1', subdiv=0)), True),
]

finals = []
for name, build, fx, *rest in ASSETS:
    if ONLY is not None and name not in ONLY:
        continue
    t = time.time()
    ob = build()
    ob.name = name
    finalize(ob, forward_x=fx, ground=rest[0] if rest else True)
    finals.append(ob)
    print(f'{name}: {len(ob.data.polygons)} faces ({time.time() - t:.1f} s)')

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
    export_texcoords=False,
    export_materials='EXPORT',
)
print('wrote', OUT)
