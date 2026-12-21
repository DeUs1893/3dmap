# Tree factory for Würzburg 3D — runs headless in Blender 5.x:
#
#   blender -b --factory-startup --python tools/blender/build_trees.py -- public/models/trees.glb
#
# Builds deciduous and conifer trees (trunk, branches, a crown of displaced
# leaf clusters), bakes ambient occlusion into vertex colors with Cycles and
# exports one GLB. Materials: "Paint" = foliage (tinted per instance in the
# app), "Bark" = wood. Foliage normals are bent toward the crown's outward
# direction so the canopy shades as one soft volume instead of facets.
# Each tree comes with a coarse far LOD (<name>_lod1). +Y up, origin at the foot.
import bpy
import bmesh
import math
import random
import sys
import time
from mathutils import Vector, Matrix, noise

ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
OUT = ARGS[0] if ARGS else 'trees.glb'

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = 'CYCLES'
scene.cycles.samples = 64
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
BARK = material('Bark', srgb(0x4b3a2a), 0.95)


def limb(bm, a, b, r0, r1, segs, bend=0.0, rings=3):
    """tapered tube from a to b with a slight sideways bend; returns its verts"""
    a = Vector(a)
    b = Vector(b)
    axis = (b - a).normalized()
    side = axis.cross(Vector((0.3, 0.9, 0.2))).normalized()
    up = axis.cross(side).normalized()
    loops = []
    for k in range(rings + 1):
        t = k / rings
        c = a.lerp(b, t) + side * math.sin(t * math.pi) * bend
        r = r0 + (r1 - r0) * t
        loops.append([bm.verts.new(c + (side * math.cos(i / segs * 2 * math.pi) + up * math.sin(i / segs * 2 * math.pi)) * r) for i in range(segs)])
    faces = []
    for k in range(rings):
        for i in range(segs):
            j = (i + 1) % segs
            faces.append(bm.faces.new((loops[k][i], loops[k][j], loops[k + 1][j], loops[k + 1][i])))
    faces.append(bm.faces.new(loops[-1]))
    # mark right away: face references do not survive later mesh operations
    for f in faces:
        f[bm.faces.layers.int['bark']] = 1
    return faces


def blob(bm, center, radius, subdiv, seed, squash=0.85):
    """one leaf cluster: an icosphere pushed in and out by noise"""
    center = Vector(center)
    res = bmesh.ops.create_icosphere(bm, subdivisions=subdiv, radius=1.0)
    for v in res['verts']:
        d = v.co.normalized()
        n = noise.noise(d * 1.7 + Vector((seed * 3.1, seed * 1.7, seed * 0.9)))
        n2 = noise.noise(d * 4.3 + Vector((seed, seed * 2.3, seed * 4.1)))
        r = radius * (1 + 0.24 * n + 0.1 * n2)
        v.co = center + Vector((d.x * r, d.y * r, d.z * r * squash))
        v[bm.verts.layers.int['leaf']] = 1


def build_tree(name, spec, lod=False, seed=1):
    rnd = random.Random(seed)
    bm = bmesh.new()
    bm.verts.layers.int.new('leaf')
    bm.faces.layers.int.new('bark')
    H = spec['height']
    th = spec['trunk']  # height where the crown begins
    r0 = spec['girth']
    segs = 6 if lod else 9
    bark_faces = []
    # trunk with a root flare, running well up into the crown
    top = Vector((rnd.uniform(-0.25, 0.25), rnd.uniform(-0.25, 0.25), th + (H - th) * 0.45))
    bark_faces += limb(bm, (0, 0, -0.3), (0, 0, 0.35), r0 * 1.55, r0, segs, 0, 1)
    bark_faces += limb(bm, (0, 0, 0.35), top, r0, r0 * 0.38, segs, rnd.uniform(-0.18, 0.18), 2 if lod else 4)
    # scaffold branches reaching into the clusters
    clusters = []
    cr = spec['crown']  # crown radius
    cz = th + (H - th) * 0.52
    ch = (H - th) * 0.5  # crown half height
    n = spec['lod_clusters'] if lod else spec['clusters']
    for i in range(n):
        if i == 0:
            p = Vector((0, 0, H - ch * 0.42))  # the top
            rad = cr * 0.62
        else:
            ang = (i / (n - 1)) * 2 * math.pi * spec.get('turns', 1.0) + rnd.uniform(-0.35, 0.35)
            lvl = rnd.uniform(-0.75, 0.55) if not spec.get('tiers') else 0.7 - 1.5 * (i / (n - 1))
            spread = cr * math.sqrt(max(0.05, 1 - lvl * lvl)) * rnd.uniform(0.5, 0.74)
            if spec.get('tiers'):
                spread = cr * (0.25 + 0.6 * (i / (n - 1)))
            p = Vector((math.cos(ang) * spread, math.sin(ang) * spread, cz + lvl * ch))
            rad = cr * rnd.uniform(0.42, 0.56) * (1.25 if lod else 1.0)
            if spec.get('tiers'):
                rad = cr * (0.3 + 0.32 * (i / (n - 1)))
        clusters.append((p, rad))
        if not lod and i > 0 and i % 2 == 0 and not spec.get('tiers'):
            start = Vector((0, 0, th * rnd.uniform(0.75, 1.0)))
            bark_faces += limb(bm, start, p, r0 * 0.3, r0 * 0.07, 5, rnd.uniform(-0.3, 0.3), 2)
    for k, (p, rad) in enumerate(clusters):
        blob(bm, p, rad, 1 if lod else 2, seed * 13 + k, spec.get('squash', 0.85))
    bm.faces.ensure_lookup_table()

    me = bpy.data.meshes.new(name)
    ob = bpy.data.objects.new(name, me)
    scene.collection.objects.link(ob)
    me.materials.append(PAINT)
    me.materials.append(BARK)
    for f in bm.faces:
        f.material_index = 1 if f[bm.faces.layers.int['bark']] else 0
        f.smooth = True
    bm.to_mesh(me)
    bm.free()
    leaf_idx = {i for i, a in enumerate(me.attributes['leaf'].data) if a.value}

    # foliage normals: mostly "outward from the crown", a little of the surface
    core = Vector((0, 0, cz - ch * 0.35))
    normals = []
    for v in me.vertices:
        if v.index in leaf_idx:
            out = (v.co - core).normalized()
            normals.append((out * 0.72 + Vector(v.normal) * 0.28).normalized())
        else:
            normals.append(Vector(v.normal))
    me.normals_split_custom_set_from_vertices([tuple(n) for n in normals])
    me.attributes.remove(me.attributes['leaf'])
    return ob


def finalize(ob):
    bpy.context.view_layer.objects.active = ob
    for o in scene.objects:
        o.select_set(o == ob)
    me = ob.data
    ca = me.color_attributes.new('AO', 'BYTE_COLOR', 'POINT')
    me.color_attributes.active_color = ca
    bpy.ops.mesh.primitive_plane_add(size=80, location=(0, 0, 0))
    plane = bpy.context.active_object
    bpy.context.view_layer.objects.active = ob
    for o in scene.objects:
        o.select_set(o == ob)
    scene.world = scene.world or bpy.data.worlds.new('World')
    t0 = time.time()
    bpy.ops.object.bake(type='AO', target='VERTEX_COLORS')
    print(f'  AO {ob.name}: {len(me.vertices)} verts, {len(me.polygons)} faces, {time.time() - t0:.1f} s')
    bpy.data.objects.remove(plane, do_unlink=True)


# heights in meters; the app scales instances around these
SPECS = {
    # broad street tree (linden, maple, plane)
    'tree_round': dict(height=11.5, trunk=3.4, girth=0.3, crown=4.3, clusters=13, lod_clusters=5, turns=2.4),
    # taller, narrower (ash, hornbeam, poplar-like)
    'tree_tall': dict(height=15.5, trunk=3.8, girth=0.32, crown=3.3, clusters=14, lod_clusters=5, turns=2.6, squash=1.15),
    # low and wide (old park oak, chestnut)
    'tree_wide': dict(height=10.0, trunk=2.6, girth=0.42, crown=5.6, clusters=15, lod_clusters=6, turns=2.6, squash=0.7),
    # conifer: stacked tiers widening downward
    'tree_conifer': dict(height=14.0, trunk=2.0, girth=0.24, crown=3.2, clusters=9, lod_clusters=4, turns=3.3, squash=0.8, tiers=True),
}

finals = []
for i, (name, spec) in enumerate(SPECS.items()):
    for lod in (False, True):
        ob = build_tree(name + ('_lod1' if lod else ''), spec, lod, seed=7 + i)
        finalize(ob)
        finals.append(ob)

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
