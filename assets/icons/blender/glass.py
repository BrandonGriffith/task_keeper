"""Glossy glass 3D 't' app icon (draft): translucent green glass tile, frosted 't'.

Usage (see ../README.md):  python glass.py [out.png] [size] [glyph.svg]
"""
import math
import os
import sys

import bpy
from mathutils import Vector  # noqa: F401

here = os.path.dirname(os.path.abspath(__file__))
out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(here, '..', 'renders', 'glass-1024.png')
size = int(sys.argv[2]) if len(sys.argv) > 2 else 1024
svg = sys.argv[3] if len(sys.argv) > 3 else os.path.join(here, '..', 'source', 't-glyph.svg')

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene

def lin(h):
    h = h.lstrip('#')
    f = lambda c: ((c / 255 + 0.055) / 1.055) ** 2.4 if c / 255 > 0.04045 else c / 255 / 12.92
    return (f(int(h[0:2], 16)), f(int(h[2:4], 16)), f(int(h[4:6], 16)), 1.0)

def material(name, color, rough=0.4, metallic=0.0, coat=0.0, spec=0.5):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes['Principled BSDF']
    b.inputs['Base Color'].default_value = lin(color)
    b.inputs['Roughness'].default_value = rough
    b.inputs['Metallic'].default_value = metallic
    for k in ('Coat Weight', 'Clearcoat'):
        if k in b.inputs: b.inputs[k].default_value = coat; break
    return m

def gradient_material(name, c1, c2, rough=0.45):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    b = nt.nodes['Principled BSDF']
    b.inputs['Roughness'].default_value = rough
    tc = nt.nodes.new('ShaderNodeTexCoord')
    sep = nt.nodes.new('ShaderNodeSeparateXYZ')
    ramp = nt.nodes.new('ShaderNodeValToRGB')
    nt.links.new(tc.outputs['Object'], sep.inputs['Vector'])
    # map object-space diagonal (-1..1) to 0..1
    mp = nt.nodes.new('ShaderNodeMath'); mp.operation = 'MULTIPLY_ADD'
    mp.inputs[1].default_value = 0.25; mp.inputs[2].default_value = 0.5
    add = nt.nodes.new('ShaderNodeMath'); add.operation = 'SUBTRACT'
    nt.links.new(sep.outputs['X'], add.inputs[0]); nt.links.new(sep.outputs['Y'], add.inputs[1])
    nt.links.new(add.outputs[0], mp.inputs[0])
    nt.links.new(mp.outputs[0], ramp.inputs['Fac'])
    ramp.color_ramp.elements[0].color = lin(c1)
    ramp.color_ramp.elements[1].color = lin(c2)
    nt.links.new(ramp.outputs['Color'], b.inputs['Base Color'])
    return m

import bmesh
def slab(name, w, h, d, bevel, mat, z=0.0, seg=10, corner=0.0):
    bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, z + d / 2))
    o = bpy.context.active_object
    o.name = name
    o.scale = (w, h, d)
    bpy.ops.object.transform_apply(scale=True)
    if corner:
        bm = bmesh.new(); bm.from_mesh(o.data)
        ed = [e for e in bm.edges if abs(e.verts[0].co.z - e.verts[1].co.z) > 1e-4]
        bmesh.ops.bevel(bm, geom=ed, offset=corner, segments=14, profile=0.5, affect='EDGES')
        bm.to_mesh(o.data); bm.free()
    bv = o.modifiers.new('bevel', 'BEVEL')
    bv.width = bevel; bv.segments = seg; bv.limit_method = 'NONE'
    o.data.materials.append(mat)
    bpy.ops.object.shade_smooth()
    return o

# ---- materials
def glass(name, color, rough, trans=1.0, emit=None, es=0.0, coat=1.0, ior=1.45):
    m = bpy.data.materials.new(name); m.use_nodes = True
    bs = m.node_tree.nodes['Principled BSDF']
    bs.inputs['Base Color'].default_value = lin(color)
    bs.inputs['Roughness'].default_value = rough
    bs.inputs['IOR'].default_value = ior
    for k in ('Transmission Weight', 'Transmission'):
        if k in bs.inputs: bs.inputs[k].default_value = trans; break
    for k in ('Coat Weight', 'Clearcoat'):
        if k in bs.inputs: bs.inputs[k].default_value = coat; break
    if emit:
        for k in ('Emission Color', 'Emission'):
            if k in bs.inputs: bs.inputs[k].default_value = lin(emit); break
        if 'Emission Strength' in bs.inputs: bs.inputs['Emission Strength'].default_value = es
    return m

tile_mat = glass('tile', '#4f9378', 0.04, emit='#315b4d', es=0.5)
under_mat = gradient_material('under', '#3d7f67', '#163328', 0.5)
t_mat = glass('t', '#efe9d6', 0.3, trans=0.7, emit='#f7f6f2', es=0.45, coat=0.8)
accent_mat = material('accent', '#f7f6f2', 0.1, coat=0.5)

# ---- tile: opaque deep-green underlay + thick glass slab on top
slab('under', 2.0, 2.0, 0.10, 0.04, under_mat, corner=0.42)
slab('glass', 2.0, 2.0, 0.34, 0.12, tile_mat, z=0.10, corner=0.42)
# inner glowing core inside the glass
core = bpy.data.materials.new('core'); core.use_nodes = True
cb = core.node_tree.nodes['Principled BSDF']
cb.inputs['Base Color'].default_value = lin('#6fcfa8')
cb.inputs['Emission Color'].default_value = lin('#58c9a0'); cb.inputs['Emission Strength'].default_value = 0.7
slab('core', 1.5, 1.5, 0.03, 0.01, core, z=0.16, corner=0.34)

# ---- the 't' glyph: import from the real app icon SVG, extrude + bevel
bpy.ops.import_curve.svg(filepath=svg)
t = [o for o in bpy.data.objects if o.type == 'CURVE'][0]
t.name = 't'
bpy.context.view_layer.objects.active = t
t.select_set(True)
d = t.data
d.dimensions = '3D'
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
d.dimensions = '2D'; d.fill_mode = 'BOTH'
# measure glyph height from curve points, then size extrusion relative to it
ys = [p.co.y for sp in d.splines for p in list(sp.bezier_points)] or [0, 1]
height = (max(ys) - min(ys)) or 1.0
d.extrude = 0.075 * height
d.bevel_depth = 0.022 * height
d.bevel_resolution = 6
d.materials.clear(); d.materials.append(t_mat)
bpy.ops.object.convert(target='MESH')
t = bpy.context.active_object
bpy.ops.object.origin_set(type='ORIGIN_GEOMETRY', center='BOUNDS')
dim = t.dimensions
scale = 1.15 / dim.y
t.scale = (scale, scale, scale)
bpy.ops.object.transform_apply(scale=True)
t.location = (0.0, 0.0, 0.44 + t.dimensions.z / 2)
bpy.ops.object.shade_smooth()
print('t dims', tuple(round(v, 3) for v in t.dimensions))

# soft contact shadow: a dark disc under the glyph, blurred by area light anyway

# ---- camera: orthographic, gentle tilt
bpy.ops.object.camera_add(location=(0, -1.6, 7.4))
cam = bpy.context.active_object
cam.data.type = 'ORTHO'
cam.data.ortho_scale = 2.55
cam.rotation_euler = (math.radians(12), 0, 0)
scene.camera = cam

# ---- lights
def area(loc, rot, energy, sz, color=(1, 1, 1)):
    bpy.ops.object.light_add(type='AREA', location=loc)
    l = bpy.context.active_object
    l.data.energy = energy; l.data.size = sz; l.data.color = color
    l.rotation_euler = tuple(math.radians(a) for a in rot)
area((-3, -4, 6), (38, -25, 0), 700, 5, (1.0, 0.97, 0.92))
area((4, -2, 3), (70, 35, 0), 220, 6, (0.85, 0.95, 1.0))
area((0, 3, 4), (-130, 0, 0), 400, 4, (0.8,1.0,0.9))
area((3,3,1.5),(-100,0,40),900,1.5,(1,1,1))
area((-3.5,0,1.2),(0,-80,0),600,1.2,(0.9,1,0.95))
area((3.5,-1,1.2),(0,80,0),400,1.2,(1,0.97,0.9))
world = bpy.data.worlds.new('w'); scene.world = world
world.use_nodes = True
world.node_tree.nodes['Background'].inputs['Strength'].default_value = 0.8

# ---- render
scene.render.engine = 'CYCLES'
scene.cycles.device = 'CPU'
scene.cycles.samples = int(sys.argv[4]) if len(sys.argv)>4 else 100
scene.cycles.use_denoising = True
scene.render.film_transparent = True
scene.render.resolution_x = size
scene.render.resolution_y = size
scene.render.image_settings.file_format = 'PNG'
scene.render.image_settings.color_mode = 'RGBA'
scene.cycles.transmission_bounces=8; scene.cycles.glossy_bounces=6; scene.cycles.max_bounces=12
scene.render.filepath = out
scene.view_settings.view_transform = 'Standard'
bpy.ops.render.render(write_still=True)
print('RENDERED', out)
