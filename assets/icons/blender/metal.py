"""Embossed metal 3D 't' app icon: brushed green tile with brass corner screws and a brushed-gold 't'.

Usage (see ../README.md):  python metal.py [out.png] [size] [glyph.svg]
"""
import math
import os
import sys

import bpy
from mathutils import Vector  # noqa: F401

here = os.path.dirname(os.path.abspath(__file__))
out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(here, '..', 'renders', 'metal-1024.png')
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


def principled(m):
    return m.node_tree.nodes['Principled BSDF']

def brushed(m, color, rough, metallic, bump_scale, strength, stretch=(1,60,1), coat=0.0, noise_color=None):
    m.use_nodes = True
    nt = m.node_tree
    b = principled(m)
    b.inputs['Base Color'].default_value = lin(color)
    b.inputs['Roughness'].default_value = rough
    b.inputs['Metallic'].default_value = metallic
    for k in ('Coat Weight','Clearcoat'):
        if k in b.inputs: b.inputs[k].default_value = coat; break
    tc = nt.nodes.new('ShaderNodeTexCoord')
    mp = nt.nodes.new('ShaderNodeMapping')
    mp.inputs['Scale'].default_value = stretch
    nz = nt.nodes.new('ShaderNodeTexNoise')
    nz.inputs['Scale'].default_value = bump_scale
    nz.inputs['Detail'].default_value = 8
    nz.inputs['Roughness'].default_value = 0.7
    bp = nt.nodes.new('ShaderNodeBump')
    bp.inputs['Strength'].default_value = strength
    bp.inputs['Distance'].default_value = 0.02
    nt.links.new(tc.outputs['Object'], mp.inputs['Vector'])
    nt.links.new(mp.outputs['Vector'], nz.inputs['Vector'])
    nt.links.new(nz.outputs['Fac'], bp.inputs['Height'])
    nt.links.new(bp.outputs['Normal'], b.inputs['Normal'])
    # subtle color variation
    ramp = nt.nodes.new('ShaderNodeValToRGB')
    c1 = lin(color); 
    ramp.color_ramp.elements[0].color = tuple(v*0.78 for v in c1[:3])+(1,)
    ramp.color_ramp.elements[1].color = tuple(min(1,v*1.18) for v in c1[:3])+(1,)
    nt.links.new(nz.outputs['Fac'], ramp.inputs['Fac'])
    nt.links.new(ramp.outputs['Color'], b.inputs['Base Color'])
    return m

green = brushed(bpy.data.materials.new('green'), '#315b4d', 0.38, 0.0, 6, 0.6, (1, 40, 1), coat=0.25)
green_dark = brushed(bpy.data.materials.new('greendark'), '#1c372e', 0.5, 0.0, 6, 0.3, (1,40,1))
gold = brushed(bpy.data.materials.new('gold'), '#d4a95a', 0.2, 1.0, 5, 0.5, (1, 120, 1))
steel = brushed(bpy.data.materials.new('screw'), '#d9c9a0', 0.32, 1.0, 20, 0.2, (1,1,1))

def cutter_sub(target, w, d, z, bevel):
    bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, z + d / 2))
    o = bpy.context.active_object
    o.scale = (w, w, d); bpy.ops.object.transform_apply(scale=True)
    bv = o.modifiers.new('bevel','BEVEL'); bv.width = bevel; bv.segments = 8; bv.limit_method='NONE'
    bpy.ops.object.modifier_apply(modifier='bevel')
    bo = target.modifiers.new('bool','BOOLEAN'); bo.operation='DIFFERENCE'; bo.object=o; bo.solver='EXACT'
    bpy.context.view_layer.objects.active = target
    bpy.ops.object.modifier_apply(modifier='bool')
    bpy.data.objects.remove(o)

TZ = 0.0
tile = slab('tile', 2.0, 2.0, 0.30, 0.30, green, z=TZ)
bpy.ops.object.modifier_apply(modifier='bevel') if False else None
top = TZ + 0.30
# engraved border groove (outer 1.66, inner panel 1.60)
bpy.context.view_layer.objects.active = tile
bpy.ops.object.modifier_apply(modifier='bevel')
cutter_sub(tile, 1.66, 0.05, top - 0.05, 0.19)
inner = slab('inner', 1.60, 1.60, 0.05, 0.16, green, z=top - 0.05 - 0.0)
# dark floor of groove
bpy.ops.mesh.primitive_cube_add(size=1, location=(0,0,top-0.045)); fl=bpy.context.active_object
fl.scale=(1.64,1.64,0.002); bpy.ops.object.transform_apply(scale=True); fl.data.materials.append(green_dark)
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
d.extrude = 0.06 * height
d.bevel_depth = 0.03 * height
d.bevel_resolution = 3
d.materials.clear(); d.materials.append(gold)
bpy.ops.object.convert(target='MESH')
t = bpy.context.active_object
bpy.ops.object.origin_set(type='ORIGIN_GEOMETRY', center='BOUNDS')
dim = t.dimensions
scale = 1.3 / dim.y
t.scale = (scale, scale, scale)
bpy.ops.object.transform_apply(scale=True)
t.location = (0.0, 0.0, top + t.dimensions.z / 2 - 0.0)
bpy.ops.object.shade_smooth()
print('t dims', tuple(round(v, 3) for v in t.dimensions))


# corner screws with recessed rings
import random
for sx in (-1,1):
    for sy in (-1,1):
        x, y = sx*0.80, sy*0.80
        # recessed ring (dark torus-ish ring)
        bpy.ops.mesh.primitive_torus_add(location=(x,y,top-0.005), major_radius=0.095, minor_radius=0.013, major_segments=48, minor_segments=12)
        r = bpy.context.active_object; r.data.materials.append(green_dark); bpy.ops.object.shade_smooth()
        bpy.ops.mesh.primitive_cylinder_add(radius=0.075, depth=0.03, vertices=48, location=(x,y,top+0.01))
        sc = bpy.context.active_object
        bv = sc.modifiers.new('b','BEVEL'); bv.width=0.012; bv.segments=4
        sc.data.materials.append(steel); bpy.ops.object.shade_smooth()
        bpy.ops.mesh.primitive_cube_add(size=1, location=(x,y,top+0.027))
        sl = bpy.context.active_object; sl.scale=(0.12,0.016,0.006)
        sl.rotation_euler=(0,0,math.radians(random.choice([30,-40,60,15])))
        sl.data.materials.append(green_dark)

# recessed decorative ring around the t
bpy.ops.mesh.primitive_torus_add(location=(0,0,top+0.003), major_radius=0.76, minor_radius=0.009, major_segments=128, minor_segments=12)
rr = bpy.context.active_object; rr.data.materials.append(green_dark); bpy.ops.object.shade_smooth()
bpy.ops.mesh.primitive_torus_add(location=(0,0,top+0.003), major_radius=0.785, minor_radius=0.005, major_segments=128, minor_segments=12)
rr = bpy.context.active_object; rr.data.materials.append(gold); bpy.ops.object.shade_smooth()

# shadow catcher
bpy.ops.mesh.primitive_plane_add(size=12, location=(0,0,-0.18))
pl = bpy.context.active_object; pl.is_shadow_catcher = True
# ---- camera
bpy.ops.object.camera_add(location=(0, -8*math.sin(math.radians(11)), 8*math.cos(math.radians(11))))
cam = bpy.context.active_object
cam.data.type = 'ORTHO'
cam.data.ortho_scale = 2.7
cam.data.shift_y = 0.0
cam.rotation_euler = (math.radians(11), 0, 0)
scene.camera = cam

def area(loc, rot, energy, sz, color=(1, 1, 1), shape='RECTANGLE'):
    bpy.ops.object.light_add(type='AREA', location=loc)
    l = bpy.context.active_object
    l.data.energy = energy; l.data.size = sz; l.data.color = color
    l.rotation_euler = tuple(math.radians(a) for a in rot)
    return l
area((-3.5, -3.5, 6), (30, -30, 0), 450, 3.0, (1.0, 0.88, 0.7))   # warm key, smallish for crisp shadow
area((4.5, 1.5, 3), (75, 40, 0), 250, 4, (0.65, 0.82, 1.0))          # cool rim
# emissive planes for reflections
def emit(loc, rot, size, strength, color):
    bpy.ops.mesh.primitive_plane_add(size=1, location=loc)
    p = bpy.context.active_object; p.scale=(size[0],size[1],1)
    p.rotation_euler = tuple(math.radians(a) for a in rot)
    m = bpy.data.materials.new('e'); m.use_nodes=True
    nt=m.node_tree; nt.nodes.clear()
    em=nt.nodes.new('ShaderNodeEmission'); em.inputs['Color'].default_value=lin(color); em.inputs['Strength'].default_value=strength
    out_=nt.nodes.new('ShaderNodeOutputMaterial'); nt.links.new(em.outputs[0], out_.inputs[0])
    p.data.materials.append(m)
    p.visible_camera=False
emit((-3,-1,3.2),(0,-55,0)  ,(3,6),6,'#fff1d6')
emit((3.5,0.5,2.5),(0,60,0),(2,6),5,'#bcd8ff')
emit((0,-4,4),(-45,0,0),(7,1.2),4,'#ffffff')

world = bpy.data.worlds.new('w'); scene.world = world
world.use_nodes = True
nt = world.node_tree
bg = nt.nodes['Background']
tcw = nt.nodes.new('ShaderNodeTexCoord'); sepw = nt.nodes.new('ShaderNodeSeparateXYZ')
rw = nt.nodes.new('ShaderNodeValToRGB')
nt.links.new(tcw.outputs['Generated'], sepw.inputs[0]); nt.links.new(sepw.outputs['Z'], rw.inputs['Fac'])
rw.color_ramp.elements[0].position=0.35; rw.color_ramp.elements[0].color=lin('#1a1a1c')
rw.color_ramp.elements[1].position=0.85; rw.color_ramp.elements[1].color=lin('#e9eef5')
nt.links.new(rw.outputs['Color'], bg.inputs['Color']); bg.inputs['Strength'].default_value=0.9

# ---- render
scene.render.engine = 'CYCLES'
scene.cycles.device = 'CPU'
scene.cycles.samples = 128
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
