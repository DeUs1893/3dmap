# Surface texture factory — runs headless in Blender 5.x:
#
#   blender -b --factory-startup --python tools/blender/build_textures.py -- public/textures [names]
#
# Models small patches of real 3D surface (granite setts, paving slabs,
# asphalt, plain-tile roofs, lawn blades, stony soil, facade bays with
# sandstone window surrounds …),
# renders them with an orthographic top camera in Cycles and writes tiles:
#   <name>_albedo.png  base color × soft AO (RGB)
#   <name>_normal.png  RG = tangent-space normal xy (x right, y up / along the
#                      road), B = height (0..1 ↔ −0.2..+0.2 m)
#   <name>_mask.png    facades only: R = plaster (tinted in the app), G = glass
# Ground tiles are exactly periodic: every element is instanced at ±period
# offsets, and the stochastic asphalt gets an offset cross-fade.
import bpy
import bmesh
import math
import os
import random
import sys
import numpy as np
import OpenImageIO as oiio
from mathutils import Vector

ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
OUT = os.path.abspath(ARGS[0] if ARGS else 'textures')
ONLY = ARGS[1].split(',') if len(ARGS) > 1 else None
os.makedirs(OUT, exist_ok=True)


def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sc = bpy.context.scene
    sc.render.engine = 'CYCLES'
    sc.cycles.samples = 64
    try:
        prefs = bpy.context.preferences.addons['cycles'].preferences
        prefs.compute_device_type = 'OPTIX'
        prefs.get_devices()
        for d in prefs.devices:
            d.use = d.type == 'OPTIX'
        sc.cycles.device = 'GPU'
    except Exception:
        pass
    sc.view_settings.view_transform = 'Standard'
    w = bpy.data.worlds.new('w')
    w.use_nodes = True
    w.node_tree.nodes['Background'].inputs['Color'].default_value = (1, 1, 1, 1)
    sc.world = w
    return sc


def material(name, color, rough=0.6, bump=None, bump_scale=0.3, voronoi=False, noise_color=None, coords='Object'):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    bsdf = nt.nodes['Principled BSDF']
    bsdf.inputs['Base Color'].default_value = (*color, 1)
    bsdf.inputs['Roughness'].default_value = rough
    tc = nt.nodes.new('ShaderNodeTexCoord')
    if noise_color:
        n = nt.nodes.new('ShaderNodeTexNoise')
        n.inputs['Scale'].default_value = noise_color[0]
        n.inputs['Detail'].default_value = 6
        nt.links.new(tc.outputs[coords], n.inputs['Vector'])
        ramp = nt.nodes.new('ShaderNodeValToRGB')
        ramp.color_ramp.elements[0].color = (*[c * noise_color[1] for c in color], 1)
        ramp.color_ramp.elements[1].color = (*[min(1, c * noise_color[2]) for c in color], 1)
        nt.links.new(n.outputs['Fac'], ramp.inputs['Fac'])
        nt.links.new(ramp.outputs['Color'], bsdf.inputs['Base Color'])
    if bump:
        tex = nt.nodes.new('ShaderNodeTexVoronoi' if voronoi else 'ShaderNodeTexNoise')
        tex.inputs['Scale'].default_value = bump
        nt.links.new(tc.outputs[coords], tex.inputs['Vector'])
        b = nt.nodes.new('ShaderNodeBump')
        b.inputs['Strength'].default_value = bump_scale
        nt.links.new(tex.outputs['Distance' if voronoi else 'Fac'], b.inputs['Height'])
        nt.links.new(b.outputs['Normal'], bsdf.inputs['Normal'])
    return m


def add_mesh(name, bm, mat, pass_index=0):
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    ob = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(ob)
    me.materials.append(mat)
    ob.pass_index = pass_index
    return ob


def set_tone(verts, tone, tone_layer):
    rgb = tone if isinstance(tone, (tuple, list)) else (tone, tone, tone)
    for v in verts:
        for loop in v.link_loops:
            loop[tone_layer] = (*rgb, 1.0)


def block(bm, cx, cy, sx, sy, h, bevel, tilt, z0=0.0, tone=1.0, tone_layer=None, yaw=0.0):
    """stone/slab: box with chamfered top, tilted and turned; per-element tone
    (gray or RGB) in a color layer"""
    r = bmesh.ops.create_cube(bm, size=1.0)
    c, s = math.cos(yaw), math.sin(yaw)
    for v in r['verts']:
        x, y, z = v.co.x * sx, v.co.y * sy, (v.co.z + 0.5) * h
        if v.co.z > 0:
            x *= 1 - bevel
            y *= 1 - bevel
            z += tilt[0] * x + tilt[1] * y
        v.co = Vector((cx + x * c - y * s, cy + x * s + y * c, z0 + z))
    if tone_layer is not None:
        set_tone(r['verts'], tone, tone_layer)


def periodic_noise(nt, S, scale, detail=6.0, roughness=0.55):
    """noise that tiles with period S: the plane is wrapped onto a torus in 4D"""
    tc = nt.nodes.new('ShaderNodeTexCoord')
    sep = nt.nodes.new('ShaderNodeSeparateXYZ')
    nt.links.new(tc.outputs['Object'], sep.inputs['Vector'])
    R = S / (2 * math.pi)
    trig = []
    for axis in ('X', 'Y'):
        ang = nt.nodes.new('ShaderNodeMath')
        ang.operation = 'MULTIPLY'
        ang.inputs[1].default_value = 2 * math.pi / S
        nt.links.new(sep.outputs[axis], ang.inputs[0])
        for op in ('COSINE', 'SINE'):
            t = nt.nodes.new('ShaderNodeMath')
            t.operation = op
            nt.links.new(ang.outputs[0], t.inputs[0])
            m = nt.nodes.new('ShaderNodeMath')
            m.operation = 'MULTIPLY'
            m.inputs[1].default_value = R
            nt.links.new(t.outputs[0], m.inputs[0])
            trig.append(m)
    comb = nt.nodes.new('ShaderNodeCombineXYZ')
    for i in range(3):
        nt.links.new(trig[i].outputs[0], comb.inputs[i])
    n = nt.nodes.new('ShaderNodeTexNoise')
    n.noise_dimensions = '4D'
    n.inputs['Scale'].default_value = scale
    n.inputs['Detail'].default_value = detail
    n.inputs['Roughness'].default_value = roughness
    nt.links.new(comb.outputs['Vector'], n.inputs['Vector'])
    nt.links.new(trig[3].outputs[0], n.inputs['W'])
    return n


def soil_material(name, lo, hi, S, scale=6.0, bump=0.35):
    """periodic two-tone soil: color ramp + bump from torus noise"""
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    bsdf = nt.nodes['Principled BSDF']
    bsdf.inputs['Roughness'].default_value = 0.95
    n = periodic_noise(nt, S, scale)
    ramp = nt.nodes.new('ShaderNodeValToRGB')
    ramp.color_ramp.elements[0].color = (*lo, 1)
    ramp.color_ramp.elements[1].color = (*hi, 1)
    nt.links.new(n.outputs['Fac'], ramp.inputs['Fac'])
    nt.links.new(ramp.outputs['Color'], bsdf.inputs['Base Color'])
    fine = periodic_noise(nt, S, scale * 9, detail=4.0)
    b = nt.nodes.new('ShaderNodeBump')
    b.inputs['Strength'].default_value = bump
    nt.links.new(fine.outputs['Fac'], b.inputs['Height'])
    nt.links.new(b.outputs['Normal'], bsdf.inputs['Normal'])
    return m


def periodic(elements, S, make):
    """instance each element at ±S offsets where it can touch the tile"""
    for e in elements:
        for dx in (-S, 0, S):
            for dy in (-S, 0, S):
                x, y = e['x'] + dx, e['y'] + dy
                if abs(x) > S / 2 + 0.4 or abs(y) > S / 2 + 0.4:
                    continue
                make(e, x, y)


def toned_material(name, color, rough, bump, bump_scale, noise_color, voronoi=False):
    """material whose base color is multiplied by the per-element 'Tone' layer"""
    m = material(name, color, rough, bump=bump, bump_scale=bump_scale, noise_color=noise_color, voronoi=voronoi)
    nt = m.node_tree
    bsdf = nt.nodes['Principled BSDF']
    attr = nt.nodes.new('ShaderNodeVertexColor')
    attr.layer_name = 'Tone'
    mul = nt.nodes.new('ShaderNodeMix')
    mul.data_type = 'RGBA'
    mul.blend_type = 'MULTIPLY'
    mul.inputs['Factor'].default_value = 1.0
    if bsdf.inputs['Base Color'].is_linked:
        nt.links.new(bsdf.inputs['Base Color'].links[0].from_socket, mul.inputs['A'])
    else:
        mul.inputs['A'].default_value = (*color, 1)
    nt.links.new(attr.outputs['Color'], mul.inputs['B'])
    nt.links.new(mul.outputs['Result'], bsdf.inputs['Base Color'])
    return m


def joint_ground(color, z):
    bpy.ops.mesh.primitive_plane_add(size=30, location=(0, 0, z))
    g = bpy.context.active_object
    g.data.materials.append(material('joint', color, 0.95, bump=300, bump_scale=0.2))


# ---------------------------------------------------------------------------
# ground surfaces
# ---------------------------------------------------------------------------
# mixed Franconian granite: warm grays, beige, a little rose and basalt
SETT_PALETTE = [(0.5, 0.49, 0.47), (0.55, 0.52, 0.48), (0.53, 0.49, 0.47), (0.45, 0.44, 0.43), (0.49, 0.48, 0.47), (0.58, 0.56, 0.52)]


def tile_sett():
    """granite setts (Kopfsteinpflaster) in loosely staggered rows; 2 m period"""
    rng = random.Random(7)
    S = 2.0
    # row heights vary a little but sum exactly to S → periodic in y
    hs = [0.1 + rng.random() * 0.026 for _ in range(17)]
    hs = [h * S / sum(hs) for h in hs]
    els = []
    y0 = -S / 2
    for rh in hs:
        # widths that sum exactly to S per row → periodic in x
        ws = []
        while S - sum(ws) > 0.24:
            ws.append(0.08 + rng.random() * 0.08)
        rem = S - sum(ws)
        ws += [rem / 2, rem / 2] if rem > 0.15 else [rem]
        x = -S / 2 + rng.random() * 0.12
        for w in ws:
            base = SETT_PALETTE[rng.randrange(len(SETT_PALETTE))]
            k = 0.88 + rng.random() * 0.22
            els.append(dict(x=x + w / 2, y=y0 + rh / 2, w=w - 0.011 - rng.random() * 0.006, h=rh - 0.011 - rng.random() * 0.006,
                            z=0.055 + rng.random() * 0.014, yaw=(rng.random() - 0.5) * 0.09,
                            tilt=((rng.random() - 0.5) * 0.14, (rng.random() - 0.5) * 0.14), tone=tuple(c * k for c in base)))
            x += w
        y0 += rh
    bm = bmesh.new()
    tone = bm.loops.layers.color.new('Tone')
    periodic(els, S, lambda e, x, y: block(bm, x, y, e['w'], e['h'], e['z'], 0.14, e['tilt'], tone=e['tone'], tone_layer=tone, yaw=e['yaw']))
    add_mesh('setts', bm, toned_material('granite', (0.9, 0.9, 0.9), 0.7, 70, 0.25, (30, 0.8, 1.15)))
    joint_ground((0.2, 0.18, 0.15), -0.004)
    return S, S


def tile_slabs():
    """concrete paving slabs 30 × 30 cm; 1.8 m period"""
    rng = random.Random(11)
    S = 1.8
    n = 6
    p = S / n
    els = []
    for i in range(n):
        for j in range(n):
            k = 0.86 + rng.random() * 0.14
            warm = rng.random() * 0.05  # sand-colored concrete, some slabs a bit more beige
            els.append(dict(x=-S / 2 + (i + 0.5) * p, y=-S / 2 + (j + 0.5) * p, tilt=((rng.random() - 0.5) * 0.012, (rng.random() - 0.5) * 0.012),
                            tone=(k, k * (0.985 - warm * 0.4), k * (0.95 - warm))))
    bm = bmesh.new()
    tone = bm.loops.layers.color.new('Tone')
    periodic(els, S, lambda e, x, y: block(bm, x, y, p - 0.009, p - 0.009, 0.05, 0.012, e['tilt'], tone=e['tone'], tone_layer=tone))
    add_mesh('slabs', bm, toned_material('concrete', (0.6, 0.58, 0.54), 0.85, 160, 0.12, (12, 0.9, 1.08)))
    joint_ground((0.25, 0.23, 0.2), -0.002)
    return S, S


GRASS_PALETTE = [(0.1, 0.22, 0.04), (0.14, 0.28, 0.05), (0.19, 0.34, 0.07), (0.24, 0.35, 0.08), (0.27, 0.32, 0.1)]


def tile_grass():
    """lawn: thousands of bent, leaning blades over dark soil; 1 m period"""
    rng = random.Random(23)
    S = 1.0
    els = []
    for _ in range(24000):
        dry = rng.random() < 0.05
        base = (0.3, 0.27, 0.13) if dry else GRASS_PALETTE[rng.randrange(len(GRASS_PALETTE))]
        k = 0.8 + rng.random() * 0.4
        els.append(dict(x=(rng.random() - 0.5) * S, y=(rng.random() - 0.5) * S, a=rng.random() * 2 * math.pi,
                        e=math.radians(15 + rng.random() * 40), L=0.04 + rng.random() * 0.06,
                        w=0.004 + rng.random() * 0.004, tone=tuple(c * k for c in base)))
    bm = bmesh.new()
    tone = bm.loops.layers.color.new('Tone')

    def blade(e, x, y):
        dx, dy = math.cos(e['a']), math.sin(e['a'])
        px, py = -dy * e['w'] / 2, dx * e['w'] / 2
        pts = []
        for t, wf in ((0.0, 1.0), (0.55, 0.7), (1.0, 0.0)):
            el = e['e'] * (1 - 0.6 * t)  # bends over toward the tip
            r = e['L'] * t * math.cos(el)
            z = e['L'] * t * math.sin(e['e']) * (1 - 0.35 * t)
            cx, cy = x + dx * r, y + dy * r
            pts.append([(cx - px * wf, cy - py * wf, z), (cx + px * wf, cy + py * wf, z)])
        vs = [bm.verts.new(p) for p in (pts[0][0], pts[0][1], pts[1][1], pts[1][0], pts[2][0])]
        bm.faces.new((vs[0], vs[1], vs[2], vs[3]))
        bm.faces.new((vs[3], vs[2], vs[4]))
        set_tone(vs, e['tone'], tone)

    periodic(els, S, blade)
    add_mesh('blades', bm, toned_material('blade', (1.0, 1.0, 1.0), 0.6, None, 0, None))
    bpy.ops.mesh.primitive_plane_add(size=3, location=(0, 0, 0))
    bpy.context.active_object.data.materials.append(soil_material('soil', (0.07, 0.055, 0.03), (0.14, 0.11, 0.06), S, 5.0))
    return S, S


def tile_earth():
    """stony Muschelkalk soil (vineyards, paths, forest floor); 2 m period"""
    rng = random.Random(31)
    S = 2.0
    els = []
    for _ in range(2600):
        r = 0.005 + rng.random() ** 2 * 0.03
        k = 0.75 + rng.random() * 0.45
        base = ((0.5, 0.47, 0.4), (0.6, 0.57, 0.5), (0.4, 0.36, 0.3))[rng.randrange(3)]
        els.append(dict(x=(rng.random() - 0.5) * S, y=(rng.random() - 0.5) * S, r=r, rot=rng.random() * math.pi,
                        tone=tuple(c * k for c in base)))
    bm = bmesh.new()
    tone = bm.loops.layers.color.new('Tone')

    def pebble(e, x, y):
        res = bmesh.ops.create_icosphere(bm, subdivisions=1, radius=e['r'])
        c, s = math.cos(e['rot']), math.sin(e['rot'])
        for v in res['verts']:
            px, py, pz = v.co.x * 1.3, v.co.y * 0.9, v.co.z * 0.45
            v.co = Vector((x + px * c - py * s, y + px * s + py * c, pz + e['r'] * 0.1))
        set_tone(res['verts'], e['tone'], tone)

    periodic(els, S, pebble)
    add_mesh('pebbles', bm, toned_material('pebble', (1.0, 1.0, 1.0), 0.8, 220, 0.2, None))
    bpy.ops.mesh.primitive_plane_add(size=5, location=(0, 0, 0))
    bpy.context.active_object.data.materials.append(soil_material('soil', (0.17, 0.13, 0.09), (0.3, 0.25, 0.18), S, 2.5, 0.5))
    return S, S


def tile_asphalt():
    """asphalt aggregate (made seamless in post); 4 m period"""
    S = 4.0
    bpy.ops.mesh.primitive_plane_add(size=S * 1.4)
    plane = bpy.context.active_object
    plane.data.materials.append(material('asphalt', (0.13, 0.13, 0.135), 0.9, bump=95, bump_scale=0.9, voronoi=True, noise_color=(9.0, 0.6, 1.45)))
    return S, S


def tile_roof():
    """plain clay tiles (Biberschwanz), rounded ends, staggered rows; 1.2 m period, +y up the slope"""
    rng = random.Random(5)
    S = 1.2
    rows = 8
    rh = S / rows
    cols = 8
    tw = S / cols
    els = []
    for r in range(rows):
        for c in range(cols):
            els.append(dict(x=-S / 2 + (c + 0.5 + (r % 2) * 0.5) * tw, y=-S / 2 + r * rh, tone=0.78 + rng.random() * 0.3, lift=rng.random() * 0.006))
    bm = bmesh.new()
    tone = bm.loops.layers.color.new('Tone')

    def make(e, x, y):
        res = bmesh.ops.create_grid(bm, x_segments=7, y_segments=4, size=0.5)
        for v in res['verts']:
            u = v.co.x + 0.5
            t = v.co.y + 0.5
            cut = 0.25 * (1 - math.sqrt(max(0.0, 1 - (2 * u - 1) ** 2)))
            yy = y + (cut + t * (1 - cut)) * rh * 2.3 - rh * 0.15
            v.co = Vector((x - tw / 2 + u * (tw - 0.007), yy, 0.01 + t * 0.028 + e['lift']))
            for loop in v.link_loops:
                loop[tone] = (e['tone'], e['tone'], e['tone'], 1.0)

    periodic(els, S, make)
    add_mesh('rooftiles', bm, toned_material('clay', (0.6, 0.27, 0.17), 0.7, 90, 0.15, (5, 0.85, 1.12)))
    joint_ground((0.16, 0.07, 0.05), -0.006)
    return S, S


# ---------------------------------------------------------------------------
# facade bays (2.7 m × 3.1 m), modeled facing the camera; plaster pass index 1,
# glass pass index 2
# ---------------------------------------------------------------------------
BAY_W, BAY_H = 2.7, 3.1


def facade_wall(opening=None, depth=0.14):
    """plaster wall around an optional opening (cx, cy, w, h) with reveals"""
    plaster = material('plaster', (0.93, 0.93, 0.93), 0.9, bump=35, bump_scale=0.35, noise_color=(3, 0.95, 1.03))
    X0, X1, Y0, Y1 = -BAY_W * 0.75, BAY_W * 0.75, -BAY_H * 0.75, BAY_H * 0.75
    rects = []
    if opening is None:
        rects.append((X0, Y0, X1, Y1))
    else:
        cx, cy, w, h = opening
        ox0, ox1, oy0, oy1 = cx - w / 2, cx + w / 2, cy - h / 2, cy + h / 2
        rects += [(X0, Y0, ox0, Y1), (ox1, Y0, X1, Y1), (ox0, Y0, ox1, oy0), (ox0, oy1, ox1, Y1)]
    bm = bmesh.new()
    for (a, b, c, d) in rects:
        vs = [bm.verts.new((a, b, 0)), bm.verts.new((c, b, 0)), bm.verts.new((c, d, 0)), bm.verts.new((a, d, 0))]
        bm.faces.new(vs)
    if opening is not None:
        # reveals (Laibung): the opening's side walls into the depth
        cx, cy, w, h = opening
        ox0, ox1, oy0, oy1 = cx - w / 2, cx + w / 2, cy - h / 2, cy + h / 2
        for (p, q) in (((ox0, oy0), (ox1, oy0)), ((ox1, oy0), (ox1, oy1)), ((ox1, oy1), (ox0, oy1)), ((ox0, oy1), (ox0, oy0))):
            vs = [bm.verts.new((p[0], p[1], 0)), bm.verts.new((q[0], q[1], 0)), bm.verts.new((q[0], q[1], -depth)), bm.verts.new((p[0], p[1], -depth))]
            bm.faces.new(vs)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    ob = add_mesh('wall', bm, plaster, 1)
    return ob


def part(size, loc, mat, idx=0, bevel=0.18):
    bpy.ops.mesh.primitive_cube_add(size=1, location=loc)
    o = bpy.context.active_object
    o.scale = size
    o.data.materials.append(mat)
    o.pass_index = idx
    if bevel:
        b = o.modifiers.new('b', 'BEVEL')
        b.width = min(size) * bevel
        b.segments = 2
    return o


def ring(w, h, bar, depth, cx, cy, z, mat, idx=0):
    """rectangular frame of four bars around an opening"""
    part((w, bar, depth), (cx, cy + h / 2 - bar / 2, z), mat, idx, 0.12)
    part((w, bar, depth), (cx, cy - h / 2 + bar / 2, z), mat, idx, 0.12)
    part((bar, h - 2 * bar, depth), (cx - w / 2 + bar / 2, cy, z), mat, idx, 0.12)
    part((bar, h - 2 * bar, depth), (cx + w / 2 - bar / 2, cy, z), mat, idx, 0.12)


def mats(stone_color=(0.74, 0.62, 0.47)):
    glass = material('glass', (0.045, 0.06, 0.075), 0.04)
    glass.node_tree.nodes['Principled BSDF'].inputs['Metallic'].default_value = 0.7
    return dict(
        stone=material('stone', stone_color, 0.8, bump=60, bump_scale=0.3, noise_color=(8, 0.86, 1.1)),
        glass=glass,
        frame=material('frame', (0.86, 0.86, 0.83), 0.45),
        dark=material('darkframe', (0.14, 0.14, 0.15), 0.45),
        wood=material('wood', (0.27, 0.15, 0.08), 0.6, bump=25, bump_scale=0.3, noise_color=(3, 0.8, 1.2)),
    )


def bay_window(style):
    rng = random.Random(hash(style) & 0xffff)
    M = mats((0.56, 0.31, 0.25) if style == 'redstone' else (0.74, 0.62, 0.47))
    ww, wh, cy = 1.05, 1.6, 0.12
    if style == 'modern':
        ww, wh = 1.35, 1.62
        facade_wall((0, cy, ww, wh), 0.1)
        ring(ww, wh, 0.07, 0.06, 0, cy, -0.02, M['dark'])
        part((ww - 0.04, wh - 0.04, 0.02), (0, cy, -0.07), M['glass'], 2, 0)
        part((0.05, wh - 0.1, 0.05), (0.18, cy, -0.03), M['dark'])
        part((ww + 0.16, 0.05, 0.12), (0, cy - wh / 2 - 0.05, 0.05), material('alu', (0.62, 0.62, 0.64), 0.35))
        return
    facade_wall((0, cy, ww, wh), 0.16)
    # sandstone surround (Gewände), sill, lintel
    part((0.15, wh + 0.18, 0.1), (-ww / 2 - 0.075, cy, 0.03), M['stone'])
    part((0.15, wh + 0.18, 0.1), (ww / 2 + 0.075, cy, 0.03), M['stone'])
    part((ww + 0.44, 0.17 if style != 'baroque' else 0.28, 0.12), (0, cy + wh / 2 + 0.1, 0.04), M['stone'])
    part((ww + 0.36, 0.1, 0.17), (0, cy - wh / 2 - 0.07, 0.07), M['stone'])
    if style == 'baroque':
        part((ww + 0.62, 0.08, 0.2), (0, cy + wh / 2 + 0.3, 0.08), M['stone'])
        part((ww * 0.82, 0.32, 0.05), (0, cy - wh / 2 - 0.32, 0.02), M['stone'])
    # recessed glazing with a white cross frame
    part((ww, wh, 0.02), (0, cy, -0.13), M['glass'], 2, 0)
    part((0.06, wh, 0.06), (0, cy, -0.08), M['frame'], 0, 0.1)
    part((ww, 0.06, 0.06), (0, cy + wh * 0.2, -0.08), M['frame'], 0, 0.1)
    for s in (-1, 1):
        part((0.05, wh, 0.05), (s * (ww / 2 - 0.025), cy, -0.09), M['frame'], 0, 0.1)
    for s in (-1, 1):
        part((ww, 0.05, 0.05), (0, cy + s * (wh / 2 - 0.025), -0.09), M['frame'], 0, 0.1)
    if style in ('shutters', 'baroque'):
        col = rng.choice([(0.17, 0.3, 0.19), (0.34, 0.36, 0.38), (0.46, 0.29, 0.16)])
        sh = material('shutter', col, 0.6, bump=28, bump_scale=0.25)
        for s in (-1, 1):
            part((ww / 2 + 0.03, wh + 0.04, 0.04), (s * (ww / 2 + 0.18 + ww / 4), cy, 0.06), sh)


def bay_shop():
    facade_wall((0, -0.25, 2.2, 2.3), 0.12)
    M = mats()
    ring(2.2, 2.3, 0.09, 0.07, 0, -0.25, -0.02, M['dark'])
    part((2.2, 2.3, 0.02), (0, -0.25, -0.09), M['glass'], 2, 0)
    part((0.06, 2.12, 0.06), (0.35, -0.25, -0.04), M['dark'])
    part((2.62, 0.36, 0.1), (0, 1.26, 0.04), M['stone'])
    part((2.4, 0.18, 0.12), (0, -1.47, 0.05), M['stone'])


def bay_door():
    facade_wall((0, -0.33, 1.18, 2.42), 0.12)
    M = mats()
    part((0.18, 2.55, 0.12), (-0.68, -0.28, 0.04), M['stone'])
    part((0.18, 2.55, 0.12), (0.68, -0.28, 0.04), M['stone'])
    part((1.54, 0.24, 0.14), (0, 1.06, 0.05), M['stone'])
    part((1.18, 2.42, 0.06), (0, -0.33, -0.08), M['wood'], 0, 0.05)
    for sx in (-0.27, 0.27):
        part((0.46, 0.95, 0.03), (sx, 0.12, -0.03), M['wood'], 0, 0.1)
        part((0.46, 0.95, 0.03), (sx, -1.0, -0.03), M['wood'], 0, 0.1)
    part((1.5, 0.12, 0.3), (0, -1.5, 0.12), M['stone'])


def bay_plain():
    facade_wall()


# ---------------------------------------------------------------------------
# render + post
# ---------------------------------------------------------------------------
def bake_image(name, w, h):
    img = bpy.data.images.new(name, w, h, alpha=False, float_buffer=True)
    img.colorspace_settings.name = 'Non-Color'
    return img


def bake(sc, sx, sy, res, facade):
    """bake the modeled detail onto a flat target plane covering exactly one
    tile (selected → active): tangent normals, diffuse color, AO and — for
    facades — the plaster / glass masks"""
    res_y = int(round(res * sy / sx))
    high = [o for o in sc.objects if o.type == 'MESH']
    bpy.ops.mesh.primitive_plane_add(size=1, location=(0, 0, 0.0 if facade else -0.02))
    target = bpy.context.active_object
    target.scale = (sx, sy, 1)
    bpy.ops.object.transform_apply(scale=True)
    mat = bpy.data.materials.new('bake_target')
    mat.use_nodes = True
    target.data.materials.append(mat)
    node = mat.node_tree.nodes.new('ShaderNodeTexImage')
    mat.node_tree.nodes.active = node
    bk = sc.render.bake
    bk.use_selected_to_active = True
    bk.cage_extrusion = 0.45
    bk.max_ray_distance = 1.0
    bk.margin = 0

    def run(kind, **kw):
        img = bake_image(f'b_{kind}', res, res_y)
        node.image = img
        for o in sc.objects:
            o.select_set(o in high or o == target)
        bpy.context.view_layer.objects.active = target
        bpy.ops.object.bake(type=kind, **kw)
        arr = np.empty(res * res_y * 4, np.float32)
        img.pixels.foreach_get(arr)
        return arr.reshape(res_y, res, 4)[::-1, :, :3]  # top row first

    normal = run('NORMAL', normal_space='TANGENT')
    height = bake_height(run)
    color = run('DIFFUSE', pass_filter={'COLOR'})
    ao = run('AO')[..., :1]
    masks = None
    if facade:
        # emission masks: R = plaster (tinted by the app), G = glass (night glow)
        saved = []
        for m in bpy.data.materials:
            if m.name == 'bake_target' or not m.node_tree:
                continue
            bsdf = m.node_tree.nodes.get('Principled BSDF')
            if not bsdf:
                continue
            ec = bsdf.inputs['Emission Color']
            es = bsdf.inputs['Emission Strength']
            if ec.is_linked:
                continue
            saved.append((ec, tuple(ec.default_value), es, es.default_value))
            base = m.name.split('.')[0]
            ec.default_value = (1.0 if base == 'plaster' else 0.0, 1.0 if base == 'glass' else 0.0, 0.0, 1.0)
            es.default_value = 1.0
        masks = run('EMIT')
        for ec, c, es, v in saved:
            ec.default_value = c
            es.default_value = v
    return normal, color, ao, masks, height


def bake_height(run, lo=-0.2, hi=0.2):
    """height map: every material temporarily emits its world-space z"""
    saved = []
    for m in bpy.data.materials:
        if m.name == 'bake_target' or not m.node_tree:
            continue
        nt = m.node_tree
        out = next((n for n in nt.nodes if n.type == 'OUTPUT_MATERIAL'), None)
        if not out or not out.inputs['Surface'].is_linked:
            continue
        prev = out.inputs['Surface'].links[0].from_socket
        geo = nt.nodes.new('ShaderNodeNewGeometry')
        sep = nt.nodes.new('ShaderNodeSeparateXYZ')
        rng = nt.nodes.new('ShaderNodeMapRange')
        rng.inputs['From Min'].default_value = lo
        rng.inputs['From Max'].default_value = hi
        em = nt.nodes.new('ShaderNodeEmission')
        nt.links.new(geo.outputs['Position'], sep.inputs['Vector'])
        nt.links.new(sep.outputs['Z'], rng.inputs['Value'])
        nt.links.new(rng.outputs['Result'], em.inputs['Color'])
        nt.links.new(em.outputs['Emission'], out.inputs['Surface'])
        saved.append((nt, out, prev, (geo, sep, rng, em)))
    h = run('EMIT')[..., :1]
    for nt, out, prev, nodes in saved:
        nt.links.new(prev, out.inputs['Surface'])
        for n in nodes:
            nt.nodes.remove(n)
    return h


def seamless(img):
    """offset cross-fade: blend with a half-period shifted copy near the borders"""
    h, w = img.shape[:2]
    shifted = np.roll(np.roll(img, h // 2, axis=0), w // 2, axis=1)
    yy = np.abs(np.linspace(-1, 1, h))[:, None]
    xx = np.abs(np.linspace(-1, 1, w))[None, :]
    edge = np.clip((np.maximum(xx, yy) - 0.55) / 0.4, 0, 1)[..., None]
    return img * (1 - edge) + shifted * edge


def write_png(path, arr):
    arr = np.clip(arr, 0, 1)
    h, w, c = arr.shape
    out = oiio.ImageOutput.create(path)
    spec = oiio.ImageSpec(w, h, c, 'uint8')
    out.open(path, spec)
    out.write_image((arr * 255 + 0.5).astype(np.uint8))
    out.close()


def to_srgb(x):
    x = np.clip(x, 0, 1)
    return np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(x, 1 / 2.4) - 0.055)


def write_tile(name, normal, color, ao, masks, height, make_seamless):
    albedo = color * (0.5 + 0.5 * ao)
    if make_seamless:
        albedo = seamless(albedo)
        normal = seamless(normal)
        height = seamless(height)
    n = normal * 2 - 1
    n = n / np.maximum(np.linalg.norm(n, axis=-1, keepdims=True), 1e-6)
    # all opaque RGB: browsers premultiply alpha when decoding through a canvas,
    # which would wipe the color of anything under alpha 0
    write_png(os.path.join(OUT, f'{name}_albedo.png'), to_srgb(albedo))
    # RG = tangent normal xy (z reconstructed in the shader), B = height
    write_png(os.path.join(OUT, f'{name}_normal.png'), np.concatenate([n[..., :2] * 0.5 + 0.5, height], -1))
    if masks is not None:
        # R = plaster (tinted with the building color), G = glass (lit at night)
        m = np.concatenate([(masks[..., :1] > 0.5), (masks[..., 1:2] > 0.5), np.zeros_like(masks[..., :1])], -1).astype(np.float32)
        write_png(os.path.join(OUT, f'{name}_mask.png'), m)


TILES = [
    ('sett', tile_sett, 512, False, False),
    ('slabs', tile_slabs, 512, False, False),
    ('asphalt', tile_asphalt, 512, False, True),
    ('roof', tile_roof, 512, False, False),
    ('grass', tile_grass, 512, False, False),
    ('earth', tile_earth, 512, False, False),
    ('bay_shutters', lambda: bay_window('shutters'), 256, True, False),
    ('bay_baroque', lambda: bay_window('baroque'), 256, True, False),
    ('bay_redstone', lambda: bay_window('redstone'), 256, True, False),
    ('bay_modern', lambda: bay_window('modern'), 256, True, False),
    ('bay_shop', bay_shop, 256, True, False),
    ('bay_door', bay_door, 256, True, False),
    ('bay_plain', bay_plain, 256, True, False),
]

for name, build, res, facade, smooth in TILES:
    if ONLY and name not in ONLY:
        continue
    sc = reset()
    size = build()
    sx, sy = (BAY_W, BAY_H) if facade else size
    normal, color, ao, masks, height = bake(sc, sx, sy, res, facade)
    write_tile(name, normal, color, ao, masks, height, smooth)
    print('tile', name, normal.shape[1], 'x', normal.shape[0])
print('done')
