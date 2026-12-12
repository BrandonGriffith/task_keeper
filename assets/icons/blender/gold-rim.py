"""3D 't' app icon: beveled green tile, gold rim, inset gradient panel, glossy extruded 't'.

Usage (see ../README.md):  python gold-rim.py [out.png] [size] [glyph.svg]
"""
import math
import os
import sys

import bpy

here = os.path.dirname(os.path.abspath(__file__))
out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(here, '..', 'renders', 'gold-rim-1024.png')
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

def slab(name, w, h, d, bevel, mat, z=0.0, seg=10):
    bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, z + d / 2))
    o = bpy.context.active_object
    o.name = name
    o.scale = (w, h, d)
    bpy.ops.object.transform_apply(scale=True)
    bv = o.modifiers.new('bevel', 'BEVEL')
    bv.width = bevel; bv.segments = seg; bv.limit_method = 'NONE'
    o.data.materials.append(mat)
    bpy.ops.object.shade_smooth()
    return o

# ---- materials
base_mat = material('base', '#264a3e', 0.42, coat=0.35)
panel_mat = gradient_material('panel', '#4a8470', '#244a3d', 0.38)
t_mat = material('t', '#f7f6f2', 0.22, coat=0.6)
accent_mat = material('accent', '#e8b25a', 0.28, metallic=0.55, coat=0.3)

# ---- tile: outer rounded base + inset gradient panel + thin accent rim
slab('base', 2.0, 2.0, 0.30, 0.34, base_mat)
slab('rim', 1.80, 1.80, 0.34, 0.28, accent_mat)
slab('panel', 1.66, 1.66, 0.38, 0.24, panel_mat)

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
t.location = (0.0, 0.0, 0.38 + t.dimensions.z / 2)
bpy.ops.object.shade_smooth()
print('t dims', tuple(round(v, 3) for v in t.dimensions))

# soft contact shadow: a dark disc under the glyph, blurred by area light anyway

# ---- camera: orthographic, gentle tilt
bpy.ops.object.camera_add(location=(0, -1.9, 7.6))
cam = bpy.context.active_object
cam.data.type = 'ORTHO'
cam.data.ortho_scale = 2.55
cam.rotation_euler = (math.radians(14), 0, 0)
scene.camera = cam

# ---- lights
def area(loc, rot, energy, sz, color=(1, 1, 1)):
    bpy.ops.object.light_add(type='AREA', location=loc)
    l = bpy.context.active_object
    l.data.energy = energy; l.data.size = sz; l.data.color = color
    l.rotation_euler = tuple(math.radians(a) for a in rot)
area((-3, -4, 6), (38, -25, 0), 700, 5, (1.0, 0.97, 0.92))
area((4, -2, 3), (70, 35, 0), 220, 6, (0.85, 0.95, 1.0))
area((0, 3, 4), (-130, 0, 0), 120, 4)
world = bpy.data.worlds.new('w'); scene.world = world
world.use_nodes = True
world.node_tree.nodes['Background'].inputs['Strength'].default_value = 0.5

# ---- render
scene.render.engine = 'CYCLES'
scene.cycles.device = 'CPU'
scene.cycles.samples = 160
scene.cycles.use_denoising = True
scene.render.film_transparent = True
scene.render.resolution_x = size
scene.render.resolution_y = size
scene.render.image_settings.file_format = 'PNG'
scene.render.image_settings.color_mode = 'RGBA'
scene.render.filepath = out
scene.view_settings.view_transform = 'Standard'
bpy.ops.render.render(write_still=True)
print('RENDERED', out)
