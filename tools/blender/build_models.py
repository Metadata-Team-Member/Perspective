"""Build matte-clay diorama 3D models for Evaluating New Information (perspective.proteastar.com).

Run headless:
    blender -b --factory-startup --python tools/blender/build_models.py

Optional studio preview render (does not touch assets/models):
    blender -b --factory-startup --python tools/blender/build_models.py -- --preview /path/to/preview.png

Exports clean .glb files to assets/models/ and strips generator/author/path metadata.
Conventions: Blender +Z up, front facing -Y -> glTF +Y up, front facing +Z.
"""
import json
import math
import struct
import sys
from pathlib import Path

import bmesh
import bpy
from mathutils import Euler, Matrix, Vector

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "assets" / "models"
OUT.mkdir(parents=True, exist_ok=True)


# ---------------------------------------------------------------------------
# Color & material helpers (matte-clay diorama palette)
# ---------------------------------------------------------------------------
def srgb_to_linear(c):
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def hex_rgba(hexstr, alpha=1.0):
    h = hexstr.lstrip("#")
    r, g, b = (int(h[i:i + 2], 16) / 255.0 for i in (0, 2, 4))
    return (srgb_to_linear(r), srgb_to_linear(g), srgb_to_linear(b), alpha)


def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def make_mat(name, hexstr, roughness=0.68, metallic=0.02, emission=None, emission_strength=0.0, coat=0.0):
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = hex_rgba(hexstr)
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if "Coat Weight" in bsdf.inputs and coat > 0:
        bsdf.inputs["Coat Weight"].default_value = coat
    if emission is not None and emission_strength > 0:
        bsdf.inputs["Emission Color"].default_value = hex_rgba(emission)
        bsdf.inputs["Emission Strength"].default_value = emission_strength
    return mat


# ---------------------------------------------------------------------------
# Mesh builders
# ---------------------------------------------------------------------------
def add_mesh_obj(name, bm, mat, smooth=True):
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    if smooth:
        for p in mesh.polygons:
            p.use_smooth = True
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    if mat is not None:
        obj.data.materials.append(mat)
    return obj


def make_lathe(name, profile_rz, segments, mat, smooth=True, scale_xy=(1.0, 1.0), offset=(0.0, 0.0, 0.0)):
    """Revolve a list of (radius, z) points around the Z axis, with optional elliptical XY scaling."""
    bm = bmesh.new()
    sx, sy = scale_xy
    ox, oy, oz = offset
    rings = []
    for r, z in profile_rz:
        if r <= 1e-5:
            v = bm.verts.new((ox, oy, z + oz))
            rings.append([v])
        else:
            ring = []
            for i in range(segments):
                a = 2.0 * math.pi * i / segments
                ring.append(bm.verts.new((ox + r * sx * math.cos(a), oy + r * sy * math.sin(a), z + oz)))
            rings.append(ring)

    for idx in range(len(rings) - 1):
        r0, r1 = rings[idx], rings[idx + 1]
        if len(r0) == 1 and len(r1) > 1:
            for i in range(segments):
                bm.faces.new((r0[0], r1[(i + 1) % segments], r1[i]))
        elif len(r0) > 1 and len(r1) == 1:
            for i in range(segments):
                bm.faces.new((r0[i], r0[(i + 1) % segments], r1[0]))
        elif len(r0) > 1 and len(r1) > 1:
            for i in range(segments):
                ni = (i + 1) % segments
                bm.faces.new((r0[i], r0[ni], r1[ni], r1[i]))

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return add_mesh_obj(name, bm, mat, smooth=smooth)


def make_box(name, size_xyz, center_xyz, bevel=0.02, segments=2, mat=None, smooth=True, rot_euler=(0, 0, 0)):
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    bmesh.ops.scale(bm, vec=Vector(size_xyz), verts=bm.verts)
    if bevel > 0:
        bmesh.ops.bevel(bm, geom=list(bm.edges), offset=bevel, segments=segments, affect='EDGES', clamp_overlap=True)
    if rot_euler != (0, 0, 0):
        bmesh.ops.rotate(bm, matrix=Euler(rot_euler, 'XYZ').to_matrix(), verts=bm.verts)
    bmesh.ops.translate(bm, vec=Vector(center_xyz), verts=bm.verts)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return add_mesh_obj(name, bm, mat, smooth=smooth)


def make_sphere(name, radius, center_xyz, mat, segs=22, rings=14, scale_xyz=(1, 1, 1), rot_euler=(0, 0, 0)):
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=segs, v_segments=rings, radius=radius)
    bmesh.ops.scale(bm, vec=Vector(scale_xyz), verts=bm.verts)
    if rot_euler != (0, 0, 0):
        bmesh.ops.rotate(bm, matrix=Euler(rot_euler, 'XYZ').to_matrix(), verts=bm.verts)
    bmesh.ops.translate(bm, vec=Vector(center_xyz), verts=bm.verts)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return add_mesh_obj(name, bm, mat, smooth=True)


def make_capsule(name, p0, p1, r0, r1, mat, segs=16, cap_rings=6):
    """Smooth tapered capsule between 3D points p0 and p1."""
    v0 = Vector(p0)
    v1 = Vector(p1)
    axis = v1 - v0
    length = axis.length
    if length < 1e-6:
        return make_sphere(name, r0, p0, mat, segs=segs, rings=cap_rings * 2)

    profile = []
    for i in range(cap_rings + 1):
        ang = -math.pi * 0.5 + (math.pi * 0.5) * (i / cap_rings)
        profile.append((r0 * math.cos(ang), r0 * math.sin(ang)))
    for i in range(cap_rings + 1):
        ang = (math.pi * 0.5) * (i / cap_rings)
        profile.append((r1 * math.cos(ang), length + r1 * math.sin(ang)))

    bm = bmesh.new()
    rings = []
    for r, z in profile:
        if r <= 1e-5:
            rings.append([bm.verts.new((0.0, 0.0, z))])
        else:
            ring = []
            for i in range(segs):
                a = 2.0 * math.pi * i / segs
                ring.append(bm.verts.new((r * math.cos(a), r * math.sin(a), z)))
            rings.append(ring)

    for idx in range(len(rings) - 1):
        ra, rb = rings[idx], rings[idx + 1]
        if len(ra) == 1 and len(rb) > 1:
            for i in range(segs):
                bm.faces.new((ra[0], rb[(i + 1) % segs], rb[i]))
        elif len(ra) > 1 and len(rb) == 1:
            for i in range(segs):
                bm.faces.new((ra[i], ra[(i + 1) % segs], rb[0]))
        elif len(ra) > 1 and len(rb) > 1:
            for i in range(segs):
                ni = (i + 1) % segs
                bm.faces.new((ra[i], ra[ni], rb[ni], rb[i]))

    quat = Vector((0, 0, 1)).rotation_difference(axis.normalized())
    bmesh.ops.rotate(bm, matrix=quat.to_matrix(), verts=bm.verts)
    bmesh.ops.translate(bm, vec=v0, verts=bm.verts)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return add_mesh_obj(name, bm, mat, smooth=True)


def make_torus(name, major_r, minor_r, center_xyz, mat, major_seg=32, minor_seg=12, rot_euler=(0, 0, 0), scale_xyz=(1, 1, 1)):
    bm = bmesh.new()
    rings = []
    for i in range(major_seg):
        theta = 2.0 * math.pi * i / major_seg
        ct, st = math.cos(theta), math.sin(theta)
        ring = []
        for j in range(minor_seg):
            phi = 2.0 * math.pi * j / minor_seg
            r = major_r + minor_r * math.cos(phi)
            x = r * ct
            y = r * st
            z = minor_r * math.sin(phi)
            ring.append(bm.verts.new((x, y, z)))
        rings.append(ring)
    for i in range(major_seg):
        ni = (i + 1) % major_seg
        for j in range(minor_seg):
            nj = (j + 1) % minor_seg
            bm.faces.new((rings[i][j], rings[ni][j], rings[ni][nj], rings[i][nj]))
    bmesh.ops.scale(bm, vec=Vector(scale_xyz), verts=bm.verts)
    if rot_euler != (0, 0, 0):
        bmesh.ops.rotate(bm, matrix=Euler(rot_euler, 'XYZ').to_matrix(), verts=bm.verts)
    bmesh.ops.translate(bm, vec=Vector(center_xyz), verts=bm.verts)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return add_mesh_obj(name, bm, mat, smooth=True)


def make_stadium_ring(name, half_straight, outer_r, inner_r, depth, center_z, mat, arc_segs=18):
    """Build a crisp bevelled pill/stadium-shaped hollow frame in the XZ plane extruded along Y."""
    def stadium_pts(r, n):
        pts = []
        for i in range(n + 1):
            a = -math.pi * 0.5 + math.pi * (i / n)
            pts.append((half_straight + r * math.cos(a), r * math.sin(a)))
        for i in range(n + 1):
            a = math.pi * 0.5 + math.pi * (i / n)
            pts.append((-half_straight + r * math.cos(a), r * math.sin(a)))
        return pts

    outer_2d = stadium_pts(outer_r, arc_segs)
    inner_2d = stadium_pts(inner_r, arc_segs)
    m = len(outer_2d)

    bm = bmesh.new()
    hy = depth * 0.5
    bev = min(0.025, (outer_r - inner_r) * 0.25, depth * 0.16)

    fo = [bm.verts.new((x, -hy, z + center_z)) for x, z in outer_2d]
    bo = [bm.verts.new((x, +hy, z + center_z)) for x, z in outer_2d]
    bi = [bm.verts.new((x, +hy, z + center_z)) for x, z in inner_2d]
    fi = [bm.verts.new((x, -hy, z + center_z)) for x, z in inner_2d]

    for i in range(m):
        ni = (i + 1) % m
        bm.faces.new((fo[i], fo[ni], bo[ni], bo[i]))
        bm.faces.new((bo[i], bo[ni], bi[ni], bi[i]))
        bm.faces.new((bi[i], bi[ni], fi[ni], fi[i]))
        bm.faces.new((fi[i], fi[ni], fo[ni], fo[i]))

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    sharp_edges = [e for e in bm.edges if e.calc_face_angle(0.0) > 0.6]
    if sharp_edges:
        bmesh.ops.bevel(bm, geom=sharp_edges, offset=bev, segments=2, affect='EDGES', clamp_overlap=True)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return add_mesh_obj(name, bm, mat, smooth=True)


def make_stadium_plate(name, half_straight, r, depth, center_y, center_z, mat, arc_segs=18):
    """Solid stadium/pill plate in XZ plane with thickness 'depth' along Y."""
    pts = []
    for i in range(arc_segs + 1):
        a = -math.pi * 0.5 + math.pi * (i / arc_segs)
        pts.append((half_straight + r * math.cos(a), r * math.sin(a)))
    for i in range(arc_segs + 1):
        a = math.pi * 0.5 + math.pi * (i / arc_segs)
        pts.append((-half_straight + r * math.cos(a), r * math.sin(a)))
    m = len(pts)

    bm = bmesh.new()
    hy = depth * 0.5
    front = [bm.verts.new((x, center_y - hy, z + center_z)) for x, z in pts]
    back = [bm.verts.new((x, center_y + hy, z + center_z)) for x, z in pts]
    for i in range(m):
        ni = (i + 1) % m
        bm.faces.new((front[i], front[ni], back[ni], back[i]))
    bm.faces.new(list(reversed(front)))
    bm.faces.new(back)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return add_mesh_obj(name, bm, mat, smooth=True)


def make_botanical_leaf(name, root_xyz, tip_xyz, width, bend, mat, roll=0.0):
    """Sleek matte-clay curved botanical leaf with subtle central crease."""
    v0 = Vector(root_xyz)
    v1 = Vector(tip_xyz)
    axis = v1 - v0
    length = axis.length
    bm = bmesh.new()

    rows = 8
    ring_verts = []
    for i in range(rows + 1):
        t = i / rows
        z = t * length
        w = width * math.sin(math.pi * (t ** 0.72)) * (1.0 - 0.12 * t)
        arch_y = -bend * math.sin(math.pi * t)
        thick = 0.016 * (1.0 - 0.55 * t)
        if i == 0 or i == rows:
            v = bm.verts.new((0.0, arch_y, z))
            ring_verts.append([v])
        else:
            vl = bm.verts.new((-w, arch_y + 0.015 * w, z))
            vf = bm.verts.new((0.0, arch_y - thick, z))
            vr = bm.verts.new((w, arch_y + 0.015 * w, z))
            vb = bm.verts.new((0.0, arch_y + thick, z))
            ring_verts.append([vl, vf, vr, vb])

    for i in range(rows):
        r0, r1 = ring_verts[i], ring_verts[i + 1]
        if len(r0) == 1:
            for k in range(4):
                bm.faces.new((r0[0], r1[k], r1[(k + 1) % 4]))
        elif len(r1) == 1:
            for k in range(4):
                bm.faces.new((r0[k], r0[(k + 1) % 4], r1[0]))
        else:
            for k in range(4):
                nk = (k + 1) % 4
                bm.faces.new((r0[k], r0[nk], r1[nk], r1[k]))

    quat = Vector((0, 0, 1)).rotation_difference(axis.normalized())
    rot = quat.to_matrix() @ Euler((0, 0, roll), 'XYZ').to_matrix()
    bmesh.ops.rotate(bm, matrix=rot, verts=bm.verts)
    bmesh.ops.translate(bm, vec=v0, verts=bm.verts)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return add_mesh_obj(name, bm, mat, smooth=True)


# ---------------------------------------------------------------------------
# Metadata stripping & export
# ---------------------------------------------------------------------------
def strip_glb_metadata(glb_path: Path):
    """Strip Blender generator string, copyright, and extras from a GLB binary cleanly."""
    raw = glb_path.read_bytes()
    magic, version, total_len = struct.unpack_from("<4sII", raw, 0)
    assert magic == b"glTF", f"Not a GLB: {glb_path}"

    offset = 12
    chunks = []
    while offset < len(raw):
        chunk_len, chunk_type = struct.unpack_from("<II", raw, offset)
        chunk_data = raw[offset + 8: offset + 8 + chunk_len]
        chunks.append((chunk_type, chunk_data))
        offset += 8 + chunk_len

    new_chunks = []
    for chunk_type, chunk_data in chunks:
        if chunk_type == 0x4E4F534A:  # JSON
            doc = json.loads(chunk_data.decode("utf-8"))
            doc["asset"] = {"version": "2.0"}
            doc.pop("extras", None)
            encoded = json.dumps(doc, separators=(",", ":")).encode("utf-8")
            pad = (4 - (len(encoded) % 4)) % 4
            encoded += b" " * pad
            new_chunks.append((chunk_type, encoded))
        else:
            pad = (4 - (len(chunk_data) % 4)) % 4
            new_chunks.append((chunk_type, chunk_data + b"\x00" * pad))

    body = b"".join(struct.pack("<II", len(d), t) + d for t, d in new_chunks)
    header = struct.pack("<4sII", b"glTF", version, 12 + len(body))
    glb_path.write_bytes(header + body)


def count_scene_tris():
    total = 0
    for obj in bpy.context.scene.objects:
        if obj.type == "MESH":
            for p in obj.data.polygons:
                total += max(1, len(p.vertices) - 2)
    return total


def export_glb(filename):
    path = OUT / filename
    tris = count_scene_tris()
    bpy.ops.export_scene.gltf(
        filepath=str(path),
        export_format="GLB",
        use_selection=False,
        export_apply=True,
        export_materials="EXPORT",
        export_copyright="",
        export_extras=False,
    )
    strip_glb_metadata(path)
    print(f"Exported {path.name:28s} | {path.stat().st_size:7d} bytes | {tris:5d} tris")


# ---------------------------------------------------------------------------
# Reusable stylised matte-clay humanoid builder
# ---------------------------------------------------------------------------
def build_stylised_person(
    prefix,
    coat_hex="#1D2E48",
    coat_accent_hex="#263B5C",
    trouser_hex="#162235",
    shoe_hex="#121A28",
    skin_hex="#E5B290",
    hair_hex="#202836",
    eye_hex="#151C28",
    scale_h=1.0,
    scarf_hex=None,
    turtleneck_hex=None,
    hair_style="wavy",      # "wavy" | "short_part" | "bob"
    pose="pockets",         # "pockets" | "gesture_l" | "gesture_r" | "open"
    teal_collar_pin=False,
):
    """Build a sleek, slender matte-clay Pixar-minimalist figure.
    Feet rest at Z = 0, front faces -Y (glTF +Z). Height ~1.62 * scale_h.
    """
    mat_coat = make_mat(f"{prefix}_Coat", coat_hex, roughness=0.72, metallic=0.02)
    mat_accent = make_mat(f"{prefix}_CoatAccent", coat_accent_hex, roughness=0.66, metallic=0.03)
    mat_trouser = make_mat(f"{prefix}_Trouser", trouser_hex, roughness=0.75, metallic=0.02)
    mat_shoe = make_mat(f"{prefix}_Shoe", shoe_hex, roughness=0.45, metallic=0.06)
    mat_skin = make_mat(f"{prefix}_Skin", skin_hex, roughness=0.64, metallic=0.0)
    mat_hair = make_mat(f"{prefix}_Hair", hair_hex, roughness=0.62, metallic=0.03)
    mat_eye = make_mat(f"{prefix}_Eye", eye_hex, roughness=0.22, metallic=0.05)

    created = []
    def track(obj):
        created.append(obj)
        return obj

    # --- Shoes (Z = 0.0 to 0.085) ---
    for side, sx in (("L", -0.095), ("R", 0.095)):
        track(make_sphere(f"{prefix}_Shoe{side}", 0.068, (sx, -0.032, 0.042), mat_shoe, segs=18, rings=12, scale_xyz=(0.82, 1.55, 0.62)))
        track(make_box(f"{prefix}_Sole{side}", (0.105, 0.195, 0.022), (sx, -0.030, 0.011), bevel=0.008, segments=2, mat=mat_shoe, smooth=True))

    # --- Tailored trousers (Z = 0.06 to 0.64) ---
    for side, sx in (("L", -0.092), ("R", 0.092)):
        track(make_capsule(f"{prefix}_Leg{side}", (sx, 0.0, 0.07), (sx * 0.92, 0.005, 0.62), 0.056, 0.074, mat_trouser, segs=16, cap_rings=4))

    # --- Tailored peacoat / jacket torso (Z = 0.49 to 1.24) ---
    coat_profile = [
        (0.0, 0.49),
        (0.205, 0.49),
        (0.215, 0.51),
        (0.200, 0.68),
        (0.184, 0.88),
        (0.196, 1.06),
        (0.202, 1.18),
        (0.165, 1.225),
        (0.095, 1.24),
        (0.0, 1.24),
    ]
    track(make_lathe(f"{prefix}_Coat", coat_profile, 28, mat_coat, smooth=True, scale_xy=(1.04, 0.72)))

    # Crisp upright coat collar & lapels
    collar_profile = [
        (0.088, 1.215),
        (0.118, 1.225),
        (0.124, 1.285),
        (0.106, 1.300),
        (0.082, 1.285),
        (0.078, 1.220),
    ]
    track(make_lathe(f"{prefix}_Collar", collar_profile, 24, mat_accent, smooth=True, scale_xy=(1.02, 0.88)))

    track(make_box(f"{prefix}_LapelL", (0.055, 0.032, 0.22), (-0.045, -0.132, 1.12), bevel=0.012, mat=mat_accent, rot_euler=(0.12, 0.0, 0.22)))
    track(make_box(f"{prefix}_LapelR", (0.055, 0.032, 0.22), (0.045, -0.132, 1.12), bevel=0.012, mat=mat_accent, rot_euler=(0.12, 0.0, -0.22)))

    if turtleneck_hex:
        mat_tn = make_mat(f"{prefix}_Turtleneck", turtleneck_hex, roughness=0.72, metallic=0.0)
        track(make_lathe(
            f"{prefix}_Turtleneck",
            [(0.068, 1.21), (0.082, 1.23), (0.082, 1.31), (0.072, 1.32), (0.062, 1.31)],
            20, mat_tn, smooth=True
        ))
    if scarf_hex:
        mat_sc = make_mat(f"{prefix}_Scarf", scarf_hex, roughness=0.78, metallic=0.0)
        track(make_torus(f"{prefix}_ScarfWrap", 0.118, 0.042, (0.0, -0.005, 1.255), mat_sc, major_seg=26, minor_seg=10, scale_xyz=(1.05, 0.92, 0.95)))
        track(make_box(f"{prefix}_ScarfTail", (0.085, 0.040, 0.28), (-0.068, -0.148, 1.07), bevel=0.016, mat=mat_sc, rot_euler=(0.08, 0.0, 0.06)))

    if teal_collar_pin:
        mat_pin = make_mat(f"{prefix}_Pin", "#48B5B0", roughness=0.45, metallic=0.12)
        track(make_sphere(f"{prefix}_LapelPin", 0.018, (-0.062, -0.152, 1.14), mat_pin, segs=12, rings=8))

    # --- Arms & Hands ---
    if pose == "pockets":
        for side, s in (("L", -1.0), ("R", 1.0)):
            sh = (s * 0.198, 0.005, 1.155)
            el = (s * 0.232, 0.032, 0.935)
            pk = (s * 0.175, -0.035, 0.745)
            track(make_capsule(f"{prefix}_UpperArm{side}", sh, el, 0.056, 0.050, mat_coat, segs=14, cap_rings=4))
            track(make_capsule(f"{prefix}_ForeArm{side}", el, pk, 0.049, 0.042, mat_coat, segs=14, cap_rings=4))
    elif pose == "gesture_l":
        track(make_capsule(f"{prefix}_UpperArmL", (-0.195, 0.005, 1.15), (-0.228, 0.02, 0.93), 0.054, 0.048, mat_coat, segs=14, cap_rings=4))
        track(make_capsule(f"{prefix}_ForeArmL", (-0.228, 0.02, 0.93), (-0.185, -0.03, 0.74), 0.047, 0.040, mat_coat, segs=14, cap_rings=4))
        track(make_capsule(f"{prefix}_UpperArmR", (0.195, 0.005, 1.15), (0.245, -0.04, 0.96), 0.054, 0.048, mat_coat, segs=14, cap_rings=4))
        track(make_capsule(f"{prefix}_ForeArmR", (0.245, -0.04, 0.96), (0.185, -0.22, 1.03), 0.046, 0.038, mat_coat, segs=14, cap_rings=4))
        track(make_sphere(f"{prefix}_HandR", 0.038, (0.175, -0.245, 1.04), mat_skin, segs=12, rings=8, scale_xyz=(0.85, 1.15, 0.85)))
    elif pose == "gesture_r":
        track(make_capsule(f"{prefix}_UpperArmL", (-0.195, 0.005, 1.15), (-0.245, -0.04, 0.96), 0.054, 0.048, mat_coat, segs=14, cap_rings=4))
        track(make_capsule(f"{prefix}_ForeArmL", (-0.245, -0.04, 0.96), (-0.180, -0.22, 1.04), 0.046, 0.038, mat_coat, segs=14, cap_rings=4))
        track(make_sphere(f"{prefix}_HandL", 0.038, (-0.170, -0.245, 1.05), mat_skin, segs=12, rings=8, scale_xyz=(0.85, 1.15, 0.85)))
        track(make_capsule(f"{prefix}_UpperArmR", (0.195, 0.005, 1.15), (0.228, 0.02, 0.93), 0.054, 0.048, mat_coat, segs=14, cap_rings=4))
        track(make_capsule(f"{prefix}_ForeArmR", (0.228, 0.02, 0.93), (0.185, -0.03, 0.74), 0.047, 0.040, mat_coat, segs=14, cap_rings=4))
    else:
        for side, s in (("L", -1.0), ("R", 1.0)):
            track(make_capsule(f"{prefix}_UpperArm{side}", (s * 0.195, 0.005, 1.15), (s * 0.235, -0.02, 0.94), 0.054, 0.048, mat_coat, segs=14, cap_rings=4))
            track(make_capsule(f"{prefix}_ForeArm{side}", (s * 0.235, -0.02, 0.94), (s * 0.205, -0.11, 0.76), 0.047, 0.039, mat_coat, segs=14, cap_rings=4))
            track(make_sphere(f"{prefix}_Hand{side}", 0.036, (s * 0.202, -0.125, 0.73), mat_skin, segs=12, rings=8))

    # --- Neck & Sculpted Head (head center Z = 1.415) ---
    track(make_capsule(f"{prefix}_Neck", (0.0, 0.0, 1.22), (0.0, -0.005, 1.32), 0.056, 0.050, mat_skin, segs=16, cap_rings=4))
    track(make_sphere(f"{prefix}_Head", 0.128, (0.0, -0.008, 1.415), mat_skin, segs=24, rings=16, scale_xyz=(0.94, 0.98, 1.08)))
    track(make_sphere(f"{prefix}_Nose", 0.022, (0.0, -0.132, 1.405), mat_skin, segs=12, rings=8, scale_xyz=(0.75, 1.05, 1.15)))
    for side, s in (("L", -1.0), ("R", 1.0)):
        track(make_sphere(f"{prefix}_Ear{side}", 0.028, (s * 0.116, 0.002, 1.412), mat_skin, segs=12, rings=8, scale_xyz=(0.45, 0.75, 1.10)))
    for side, s in (("L", -1.0), ("R", 1.0)):
        track(make_sphere(f"{prefix}_Eye{side}", 0.014, (s * 0.044, -0.120, 1.428), mat_eye, segs=12, rings=8, scale_xyz=(0.95, 0.70, 1.05)))
        track(make_box(f"{prefix}_Brow{side}", (0.036, 0.012, 0.009), (s * 0.044, -0.123, 1.454), bevel=0.004, mat=mat_hair, rot_euler=(0, 0, s * -0.08)))

    # --- Sculpted Matte-Clay Hair ---
    if hair_style == "wavy":
        track(make_sphere(f"{prefix}_HairBase", 0.136, (0.0, 0.014, 1.448), mat_hair, segs=22, rings=14, scale_xyz=(0.97, 1.02, 0.96)))
        track(make_sphere(f"{prefix}_HairWaveTop", 0.105, (0.012, -0.015, 1.535), mat_hair, segs=18, rings=12, scale_xyz=(1.05, 1.12, 0.65), rot_euler=(-0.18, 0.12, 0.0)))
        track(make_sphere(f"{prefix}_HairQuiff", 0.072, (-0.032, -0.072, 1.525), mat_hair, segs=16, rings=10, scale_xyz=(1.05, 0.85, 0.72), rot_euler=(0.15, -0.25, 0.1)))
        track(make_sphere(f"{prefix}_HairBack", 0.112, (0.0, 0.056, 1.415), mat_hair, segs=18, rings=12, scale_xyz=(0.96, 0.78, 1.08)))
    elif hair_style == "short_part":
        track(make_sphere(f"{prefix}_HairBase", 0.133, (0.0, 0.012, 1.445), mat_hair, segs=20, rings=14, scale_xyz=(0.97, 1.00, 0.94)))
        track(make_sphere(f"{prefix}_HairSidePart", 0.088, (0.038, -0.025, 1.520), mat_hair, segs=16, rings=10, scale_xyz=(1.15, 0.95, 0.58), rot_euler=(-0.10, -0.18, 0.0)))
    elif hair_style == "bob":
        track(make_sphere(f"{prefix}_HairCrown", 0.138, (0.0, 0.016, 1.448), mat_hair, segs=22, rings=14, scale_xyz=(1.02, 1.02, 0.96)))
        track(make_sphere(f"{prefix}_HairBobL", 0.082, (-0.095, 0.025, 1.385), mat_hair, segs=16, rings=10, scale_xyz=(0.72, 0.92, 1.35)))
        track(make_sphere(f"{prefix}_HairBobR", 0.082, (0.095, 0.025, 1.385), mat_hair, segs=16, rings=10, scale_xyz=(0.72, 0.92, 1.35)))
        track(make_sphere(f"{prefix}_HairBobBack", 0.115, (0.0, 0.068, 1.385), mat_hair, segs=18, rings=12, scale_xyz=(1.05, 0.75, 1.25)))

    if abs(scale_h - 1.0) > 1e-4:
        for obj in created:
            for v in obj.data.vertices:
                v.co *= scale_h
            obj.data.update()

    return created


# ---------------------------------------------------------------------------
# 1. Observer (observer.glb)
# ---------------------------------------------------------------------------
def build_observer():
    reset_scene()
    build_stylised_person(
        prefix="Observer",
        coat_hex="#1E2F4A",
        coat_accent_hex="#283E60",
        trouser_hex="#172336",
        shoe_hex="#121B2A",
        skin_hex="#E6B392",
        hair_hex="#202836",
        eye_hex="#151C28",
        scale_h=1.0,
        hair_style="wavy",
        pose="pockets",
        teal_collar_pin=True,
    )
    export_glb("observer.glb")


# ---------------------------------------------------------------------------
# 2. Speakers (speaker.glb, speaker_left.glb, speaker_right.glb)
# ---------------------------------------------------------------------------
def build_speaker_generic():
    reset_scene()
    build_stylised_person(
        prefix="Speaker",
        coat_hex="#2D405C",
        coat_accent_hex="#394F70",
        trouser_hex="#1C283B",
        shoe_hex="#141C2B",
        skin_hex="#DFAD8D",
        hair_hex="#2A262A",
        eye_hex="#151C28",
        scale_h=0.95,
        scarf_hex="#D99B4E",
        hair_style="short_part",
        pose="open",
    )
    export_glb("speaker.glb")


def build_speaker_left():
    reset_scene()
    build_stylised_person(
        prefix="SpeakerLeft",
        coat_hex="#54383F",
        coat_accent_hex="#69464E",
        trouser_hex="#252433",
        shoe_hex="#181924",
        skin_hex="#E2AE8E",
        hair_hex="#362825",
        eye_hex="#151C28",
        scale_h=0.95,
        scarf_hex="#D9A06C",
        hair_style="short_part",
        pose="gesture_l",
    )
    export_glb("speaker_left.glb")


def build_speaker_right():
    reset_scene()
    build_stylised_person(
        prefix="SpeakerRight",
        coat_hex="#234857",
        coat_accent_hex="#2F5E70",
        trouser_hex="#192836",
        shoe_hex="#131D28",
        skin_hex="#D49E7E",
        hair_hex="#1E2836",
        eye_hex="#151C28",
        scale_h=0.95,
        turtleneck_hex="#C8D9E3",
        hair_style="bob",
        pose="gesture_r",
    )
    export_glb("speaker_right.glb")


# ---------------------------------------------------------------------------
# 3. Vantage Pedestals (vantage_pedestal.glb for main + vantage_pedestal_tall.glb for v3)
# ---------------------------------------------------------------------------
def _make_tiered_pedestal(tiers, rim_teal=True):
    """Build a crisp 3-tier matte-clay circular dais. Each tier is (radius, z_bot, z_top)."""
    mat_base = make_mat("PedestalSlate", "#23344F", roughness=0.66, metallic=0.04)
    mat_rim = make_mat("PedestalRim", "#314668", roughness=0.55, metallic=0.05)
    mat_teal = make_mat("PedestalTeal", "#55E8D8", roughness=0.30, metallic=0.08, emission="#3EE4D2", emission_strength=0.55)

    for idx, (r, z0, z1) in enumerate(tiers):
        h = z1 - z0
        bev = min(0.018, h * 0.28)
        profile = [
            (0.0, z0),
            (r + 0.008, z0),
            (r + 0.008, z0 + bev * 0.4),
            (r, z1 - bev),
            (r - bev * 0.9, z1),
            (0.0, z1),
        ]
        make_lathe(f"PedestalTier_{idx + 1}", profile, 56, mat_base, smooth=True)
        make_torus(f"PedestalRim_{idx + 1}", r - bev * 0.45, bev * 0.42, (0, 0, z1 - bev * 0.35), mat_rim, major_seg=56, minor_seg=10)

    if rim_teal:
        top_r, _, top_z = tiers[-1]
        make_torus("PedestalTopAccent", top_r - 0.065, 0.010, (0, 0, top_z + 0.002), mat_teal, major_seg=48, minor_seg=10)


def build_vantage_pedestal():
    """Drop-in compatible 3-tier pedestal with top at Z = 0.11 (matches oy = 0.11 on current main)."""
    reset_scene()
    _make_tiered_pedestal([
        (1.16, 0.000, 0.036),
        (0.96, 0.036, 0.074),
        (0.76, 0.074, 0.110),
    ], rim_teal=True)
    export_glb("vantage_pedestal.glb")


def build_vantage_pedestal_tall():
    """Hero diorama 3-tier circular dais matching the reference image (top at Z = 0.45)."""
    reset_scene()
    _make_tiered_pedestal([
        (1.24, 0.000, 0.150),
        (1.03, 0.150, 0.300),
        (0.82, 0.300, 0.450),
    ], rim_teal=False)
    export_glb("vantage_pedestal_tall.glb")


# ---------------------------------------------------------------------------
# 4. Spectrum Gauge (scale_rig.glb for main + scale_pill_frame.glb for v3)
# ---------------------------------------------------------------------------
def build_scale_rig():
    """Drop-in compatible matte-clay pill-frame scale rig (X = -4..+4, beam center Z = 0.65)."""
    reset_scene()
    mat_frame = make_mat("ScaleSlateFrame", "#293B56", roughness=0.58, metallic=0.06)
    mat_recess = make_mat("ScaleRecess", "#162438", roughness=0.68, metallic=0.04)
    mat_glow = make_mat("ScaleTealGlow", "#45E5D5", roughness=0.28, metallic=0.05, emission="#32DFCE", emission_strength=0.65)
    mat_post_l = make_mat("ScalePostLeft", "#E88B5A", roughness=0.52, metallic=0.05, emission="#E88B5A", emission_strength=0.28)
    mat_post_r = make_mat("ScalePostRight", "#55E8D8", roughness=0.52, metallic=0.05, emission="#55E8D8", emission_strength=0.28)
    mat_tick = make_mat("ScaleTick", "#9BB5D6", roughness=0.45, metallic=0.08)

    make_stadium_ring("MainPillFrame", half_straight=3.14, outer_r=0.24, inner_r=0.145, depth=0.34, center_z=0.65, mat=mat_frame, arc_segs=16)
    make_stadium_plate("MainPillCore", half_straight=3.14, r=0.148, depth=0.18, center_y=0.0, center_z=0.65, mat=mat_recess, arc_segs=16)
    make_stadium_plate("MainPillGlow", half_straight=3.12, r=0.088, depth=0.22, center_y=0.0, center_z=0.65, mat=mat_glow, arc_segs=16)

    for sx in (-2.75, 2.75):
        make_box(f"Leg_{sx}", (0.16, 0.22, 0.44), (sx, 0.0, 0.22), bevel=0.035, mat=mat_frame, smooth=True)
        make_box(f"Foot_{sx}", (0.44, 0.50, 0.055), (sx, 0.0, 0.0275), bevel=0.02, mat=mat_frame, smooth=True)

    make_box("EndPost0", (0.16, 0.34, 1.32), (-4.0, 0.0, 0.66), bevel=0.045, mat=mat_frame, smooth=True)
    make_box("EndPost0Cap", (0.18, 0.36, 0.14), (-4.0, 0.0, 1.28), bevel=0.035, mat=mat_post_l, smooth=True)
    make_box("EndPost100", (0.16, 0.34, 1.32), (4.0, 0.0, 0.66), bevel=0.045, mat=mat_frame, smooth=True)
    make_box("EndPost100Cap", (0.18, 0.36, 0.14), (4.0, 0.0, 1.28), bevel=0.035, mat=mat_post_r, smooth=True)

    for idx, tx in enumerate((-2.0, 0.0, 2.0)):
        h = 0.10 if tx == 0.0 else 0.065
        make_box(f"Tick_{idx}", (0.045, 0.36, h), (tx, 0.0, 0.89 + h * 0.3), bevel=0.012, mat=mat_tick, smooth=True)

    export_glb("scale_rig.glb")


def build_scale_pill_frame():
    """Hero floating matte-clay pill-frame spectrum gauge matching the reference image.
    Spans X = -4.05..+4.05, centered at Z = 0.65 (outer height 0.56, inner channel height 0.37).
    """
    reset_scene()
    mat_outer = make_mat("PillOuterSlate", "#2D3F5B", roughness=0.56, metallic=0.06)
    mat_back = make_mat("PillInnerBack", "#142236", roughness=0.68, metallic=0.04)
    mat_lip = make_mat("PillInnerLip", "#3A5173", roughness=0.50, metallic=0.06)

    make_stadium_ring("PillOuterFrame", half_straight=3.77, outer_r=0.28, inner_r=0.185, depth=0.34, center_z=0.65, mat=mat_outer, arc_segs=20)
    make_stadium_ring("PillInnerBevel", half_straight=3.77, outer_r=0.195, inner_r=0.175, depth=0.26, center_z=0.65, mat=mat_lip, arc_segs=20)
    make_stadium_plate("PillRecessBack", half_straight=3.77, r=0.182, depth=0.08, center_y=0.02, center_z=0.65, mat=mat_back, arc_segs=20)

    export_glb("scale_pill_frame.glb")


# ---------------------------------------------------------------------------
# 5. Marker Puck (marker_puck.glb) & Evidence Orb (evidence_orb.glb)
# ---------------------------------------------------------------------------
def build_marker_puck():
    reset_scene()
    mat_collar = make_mat("MarkerSlate", "#DCE6F2", roughness=0.45, metallic=0.08)
    mat_beacon = make_mat("MarkerAmber", "#F2A93B", roughness=0.32, metallic=0.08, emission="#F2A93B", emission_strength=0.65)
    mat_ring = make_mat("MarkerRing", "#EBF2FA", roughness=0.38, metallic=0.12)

    make_box("MarkerCollar", (0.30, 0.44, 0.56), (0, 0, 0.65), bevel=0.075, segments=3, mat=mat_collar, smooth=True)
    make_box("MarkerStrip", (0.10, 0.465, 0.36), (0, 0, 0.65), bevel=0.025, segments=2, mat=mat_beacon, smooth=True)
    make_sphere("MarkerBeacon", 0.19, (0, 0, 1.24), mat_beacon, segs=22, rings=14, scale_xyz=(0.88, 0.88, 1.28))
    make_torus("MarkerHalo", 0.30, 0.022, (0, 0, 1.24), mat_ring, major_seg=32, minor_seg=10)

    export_glb("marker_puck.glb")


def build_evidence_orb():
    reset_scene()
    mat_orb = make_mat("EvidenceCore", "#7FD9F0", roughness=0.34, metallic=0.05, emission="#55CBE8", emission_strength=0.55)
    mat_band = make_mat("EvidenceBand", "#E6EFF8", roughness=0.42, metallic=0.10)

    make_sphere("EvidenceSphere", 0.21, (0, 0, 0), mat_orb, segs=22, rings=14)
    make_torus("EvidenceRing", 0.285, 0.018, (0, 0, 0), mat_band, major_seg=32, minor_seg=10, rot_euler=(0.45, 0.22, 0))

    export_glb("evidence_orb.glb")


# ---------------------------------------------------------------------------
# 6. Diorama Backdrop Props
# ---------------------------------------------------------------------------
def build_diorama_arch():
    """Recessed matte dark-navy architectural alcove/arch with circular inner medallion.
    Bottom at Z = 0, front faces -Y. Width ~1.76, height ~2.68, depth ~0.36.
    """
    reset_scene()
    mat_frame = make_mat("ArchFrame", "#1F314C", roughness=0.68, metallic=0.03)
    mat_recess = make_mat("ArchRecess", "#142236", roughness=0.76, metallic=0.02)
    mat_medallion = make_mat("ArchMedallion", "#263B5B", roughness=0.62, metallic=0.03)

    def arch_pts(half_w, straight_h, n=18):
        pts = [(-half_w, 0.0), (half_w, 0.0)]
        for i in range(n + 1):
            a = math.pi * (i / n)
            pts.append((half_w * math.cos(a), straight_h + half_w * math.sin(a)))
        return pts

    outer_2d = arch_pts(0.88, 1.80, n=20)
    inner_2d = arch_pts(0.64, 1.76, n=20)
    m = len(outer_2d)

    bm = bmesh.new()
    hy = 0.18
    fo = [bm.verts.new((x, -hy, z)) for x, z in outer_2d]
    bo = [bm.verts.new((x, +hy, z)) for x, z in outer_2d]
    bi = [bm.verts.new((x, +hy, z)) for x, z in inner_2d]
    fi = [bm.verts.new((x, -hy, z)) for x, z in inner_2d]

    for i in range(m):
        ni = (i + 1) % m
        bm.faces.new((fo[i], fo[ni], bo[ni], bo[i]))
        bm.faces.new((bo[i], bo[ni], bi[ni], bi[i]))
        bm.faces.new((bi[i], bi[ni], fi[ni], fi[i]))
        bm.faces.new((fi[i], fi[ni], fo[ni], fo[i]))

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    sharp = [e for e in bm.edges if e.calc_face_angle(0.0) > 0.6]
    if sharp:
        bmesh.ops.bevel(bm, geom=sharp, offset=0.032, segments=2, affect='EDGES', clamp_overlap=True)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    add_mesh_obj("ArchOuterMoulding", bm, mat_frame, smooth=True)

    bm_back = bmesh.new()
    b_front = [bm_back.verts.new((x, 0.04, z)) for x, z in inner_2d]
    b_back = [bm_back.verts.new((x, 0.16, z)) for x, z in inner_2d]
    for i in range(m):
        ni = (i + 1) % m
        bm_back.faces.new((b_front[i], b_front[ni], b_back[ni], b_back[i]))
    bm_back.faces.new(list(reversed(b_front)))
    bm_back.faces.new(b_back)
    bmesh.ops.recalc_face_normals(bm_back, faces=bm_back.faces)
    add_mesh_obj("ArchBackPanel", bm_back, mat_recess, smooth=True)

    make_sphere("ArchMedallion", 0.24, (0.0, 0.01, 1.72), mat_medallion, segs=26, rings=12, scale_xyz=(1.0, 0.22, 1.0))

    export_glb("diorama_arch.glb")


def build_diorama_foliage_left():
    """Smooth matte-slate river pebbles + sleek matte-teal botanical leaves. Bottom at Z = 0."""
    reset_scene()
    mat_stone1 = make_mat("StoneDark", "#21324B", roughness=0.72, metallic=0.02)
    mat_stone2 = make_mat("StoneMid", "#2A3E5C", roughness=0.68, metallic=0.02)
    mat_leaf1 = make_mat("LeafTealDark", "#256673", roughness=0.60, metallic=0.02)
    mat_leaf2 = make_mat("LeafTealBright", "#358A93", roughness=0.56, metallic=0.02)
    mat_stem = make_mat("LeafStem", "#1E525E", roughness=0.64, metallic=0.02)

    make_sphere("PebbleBase", 0.34, (0.0, 0.0, 0.14), mat_stone1, segs=22, rings=14, scale_xyz=(1.15, 0.92, 0.44))
    make_sphere("PebbleTop", 0.22, (0.06, -0.02, 0.33), mat_stone2, segs=20, rings=12, scale_xyz=(1.05, 0.88, 0.48))

    leaves = [
        ((0.0, 0.0, 0.36), (-0.42, -0.06, 1.18), 0.16, 0.08, mat_leaf1, 0.35),
        ((0.02, 0.0, 0.38), (0.05, -0.02, 1.52), 0.18, 0.06, mat_leaf2, 0.05),
        ((0.05, 0.02, 0.38), (0.46, -0.04, 1.24), 0.16, 0.08, mat_leaf2, -0.35),
        ((-0.04, 0.04, 0.35), (-0.28, 0.16, 0.88), 0.12, 0.06, mat_leaf1, 0.55),
    ]
    for idx, (p0, p1, w, bend, m, roll) in enumerate(leaves):
        mid = (
            p0[0] + (p1[0] - p0[0]) * 0.32,
            p0[1] + (p1[1] - p0[1]) * 0.32,
            p0[2] + (p1[2] - p0[2]) * 0.32,
        )
        make_capsule(f"StemL_{idx}", p0, mid, 0.018, 0.012, mat_stem, segs=10, cap_rings=3)
        make_botanical_leaf(f"LeafL_{idx}", mid, p1, w, bend, m, roll=roll)

    export_glb("diorama_foliage_left.glb")


def build_diorama_foliage_right():
    """Three stacked matte-slate zen stones + sleek matte-teal sprout on top. Bottom at Z = 0."""
    reset_scene()
    mat_s1 = make_mat("ZenStone1", "#20314A", roughness=0.72, metallic=0.02)
    mat_s2 = make_mat("ZenStone2", "#283C59", roughness=0.68, metallic=0.02)
    mat_s3 = make_mat("ZenStone3", "#31496A", roughness=0.65, metallic=0.02)
    mat_leaf1 = make_mat("SproutDark", "#256673", roughness=0.58, metallic=0.02)
    mat_leaf2 = make_mat("SproutBright", "#38919A", roughness=0.54, metallic=0.02)
    mat_stem = make_mat("SproutStem", "#1E525E", roughness=0.64, metallic=0.02)

    make_sphere("ZenStoneBottom", 0.38, (0.0, 0.0, 0.16), mat_s1, segs=22, rings=14, scale_xyz=(1.18, 0.95, 0.44))
    make_sphere("ZenStoneMiddle", 0.28, (-0.02, 0.0, 0.41), mat_s2, segs=20, rings=12, scale_xyz=(1.12, 0.92, 0.46))
    make_sphere("ZenStoneTop", 0.19, (0.01, -0.01, 0.61), mat_s3, segs=18, rings=12, scale_xyz=(1.08, 0.90, 0.48))

    leaves = [
        ((0.0, 0.0, 0.68), (-0.34, -0.04, 1.24), 0.14, 0.07, mat_leaf1, 0.40),
        ((0.0, 0.0, 0.69), (0.02, -0.02, 1.46), 0.15, 0.05, mat_leaf2, 0.0),
        ((0.02, 0.0, 0.68), (0.36, -0.05, 1.20), 0.14, 0.07, mat_leaf2, -0.40),
    ]
    for idx, (p0, p1, w, bend, m, roll) in enumerate(leaves):
        mid = (
            p0[0] + (p1[0] - p0[0]) * 0.28,
            p0[1] + (p1[1] - p0[1]) * 0.28,
            p0[2] + (p1[2] - p0[2]) * 0.28,
        )
        make_capsule(f"StemR_{idx}", p0, mid, 0.016, 0.011, mat_stem, segs=10, cap_rings=3)
        make_botanical_leaf(f"LeafR_{idx}", mid, p1, w, bend, m, roll=roll)

    export_glb("diorama_foliage_right.glb")


def build_diorama_cloud():
    """Soft matte dark-slate stylised cloud silhouette for the right backdrop. Bottom at Z = 0."""
    reset_scene()
    mat_cloud = make_mat("CloudSlate", "#22344F", roughness=0.74, metallic=0.02)

    puffs = [
        ((-0.78, 0.0, 0.34), 0.44, (1.15, 0.46, 0.82)),
        ((-0.18, -0.01, 0.64), 0.68, (1.08, 0.48, 1.02)),
        ((0.52, 0.0, 0.50), 0.54, (1.12, 0.46, 0.94)),
        ((0.98, 0.01, 0.30), 0.36, (1.10, 0.44, 0.82)),
        ((0.08, 0.0, 0.22), 0.55, (2.25, 0.38, 0.42)),
    ]
    for idx, (pos, r, sc) in enumerate(puffs):
        make_sphere(f"CloudPuff_{idx}", r, pos, mat_cloud, segs=22, rings=14, scale_xyz=sc)

    export_glb("diorama_cloud.glb")


# ---------------------------------------------------------------------------
# 7. Stylised Pink Lady Apple (apple_pink_lady.glb) for Chapter 6
# ---------------------------------------------------------------------------
def build_apple_pink_lady():
    """Matte-clay Pink Lady apple with dimpled crown, curved stem, and sage-teal leaf.
    Centered at (0, 0, 0), radius ~0.38 (matches appleGroup in src/scene.js).
    """
    reset_scene()
    mat_apple = make_mat("PinkLadySkin", "#DF5A6A", roughness=0.52, metallic=0.02, coat=0.12)
    mat_stem = make_mat("AppleStem", "#5E402C", roughness=0.72, metallic=0.02)
    mat_leaf = make_mat("AppleLeaf", "#3E917E", roughness=0.56, metallic=0.02)

    apple_profile = [
        (0.000, -0.295),
        (0.060, -0.335),
        (0.145, -0.355),
        (0.235, -0.325),
        (0.305, -0.235),
        (0.355, -0.105),
        (0.382,  0.045),
        (0.376,  0.175),
        (0.330,  0.275),
        (0.245,  0.340),
        (0.145,  0.355),
        (0.065,  0.315),
        (0.000,  0.260),
    ]
    make_lathe("PinkLadyBody", apple_profile, 36, mat_apple, smooth=True, scale_xy=(1.02, 0.98))

    make_capsule("AppleStemLower", (0.0, 0.0, 0.25), (0.02, -0.01, 0.44), 0.024, 0.018, mat_stem, segs=12, cap_rings=4)
    make_capsule("AppleStemUpper", (0.02, -0.01, 0.44), (0.075, -0.03, 0.55), 0.018, 0.023, mat_stem, segs=12, cap_rings=4)
    make_botanical_leaf("AppleLeaf", (0.025, -0.01, 0.41), (0.34, -0.08, 0.52), 0.115, 0.055, mat_leaf, roll=-0.25)

    export_glb("apple_pink_lady.glb")


# ---------------------------------------------------------------------------
# Studio Diorama Preview Renderer (for visual verification)
# ---------------------------------------------------------------------------
def render_studio_preview(out_path: Path):
    """Assemble all exported .glb models into a studio diorama shot matching the reference image."""
    reset_scene()
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 56
    scene.cycles.use_denoising = True
    scene.render.resolution_x = 1280
    scene.render.resolution_y = 720
    scene.render.resolution_percentage = 100
    scene.view_settings.view_transform = "AgX"

    world = bpy.data.worlds.new("DioramaWorld")
    scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    bg.inputs["Color"].default_value = hex_rgba("#1A2A42")
    bg.inputs["Strength"].default_value = 0.85

    mat_floor = make_mat("StudioFloor", "#1D2F4A", roughness=0.76, metallic=0.02)
    make_box("Floor", (32.0, 26.0, 0.2), (0.0, 1.0, -0.1), bevel=0.0, mat=mat_floor, smooth=False)
    make_box("BackWall", (32.0, 0.2, 16.0), (0.0, 6.8, 7.8), bevel=0.0, mat=mat_floor, smooth=False)

    def place_glb(filename, loc=(0, 0, 0), rot_z=0.0, scale=1.0):
        before = set(bpy.context.scene.objects)
        bpy.ops.import_scene.gltf(filepath=str(OUT / filename))
        added = [o for o in bpy.context.scene.objects if o not in before]
        roots = [o for o in added if o.parent is None]
        empty = bpy.data.objects.new(f"Root_{filename}", None)
        bpy.context.collection.objects.link(empty)
        for r in roots:
            r.parent = empty
        empty.location = loc
        empty.rotation_euler = (0.0, 0.0, rot_z)
        empty.scale = (scale, scale, scale)
        return empty

    place_glb("vantage_pedestal_tall.glb", loc=(-3.45, -0.45, 0.0))
    place_glb("observer.glb", loc=(-3.45, -0.45, 0.45), rot_z=math.pi * 0.48)

    place_glb("scale_pill_frame.glb", loc=(0.65, 0.0, 0.35))
    mat_bar_glow = make_mat("PreviewTealFill", "#4AF2E2", roughness=0.25, metallic=0.0, emission="#2BE3D2", emission_strength=1.9)
    make_stadium_plate("PreviewFillBar", half_straight=3.68, r=0.145, depth=0.06, center_y=-0.06, center_z=1.00, mat=mat_bar_glow, arc_segs=18)
    bpy.data.objects["PreviewFillBar"].location.x = 0.65
    place_glb("marker_puck.glb", loc=(1.85, 0.0, 0.35))

    mat_ray = make_mat("PreviewRay", "#5BF2E4", roughness=0.2, metallic=0.0, emission="#3EEAD8", emission_strength=1.6)
    eye_pt = Vector((-3.28, -0.45, 1.88))
    for tx in (-1.0, 0.3, 1.6, 2.9, 4.1):
        make_capsule(f"Ray_{tx}", eye_pt, Vector((tx, -0.05, 1.05)), 0.011, 0.020, mat_ray, segs=8, cap_rings=2)

    place_glb("diorama_arch.glb", loc=(-4.95, 3.3, 0.0), rot_z=0.0)
    place_glb("diorama_foliage_left.glb", loc=(-5.05, 0.9, 0.0), rot_z=0.22)
    place_glb("diorama_cloud.glb", loc=(4.15, 3.2, 0.0), rot_z=0.0)
    place_glb("diorama_foliage_right.glb", loc=(4.95, 0.75, 0.0), rot_z=-0.22)

    place_glb("speaker_left.glb", loc=(-1.35, 2.75, 0.0), rot_z=0.28, scale=1.08)
    place_glb("speaker_right.glb", loc=(0.65, 2.75, 0.0), rot_z=-0.28, scale=1.08)
    place_glb("apple_pink_lady.glb", loc=(-0.35, 1.65, 2.25), rot_z=0.35, scale=0.88)
    place_glb("evidence_orb.glb", loc=(2.95, 1.15, 2.25), scale=0.92)

    def add_area_light(name, loc, target, energy, size, color_hex):
        ldata = bpy.data.lights.new(name=name, type="AREA")
        ldata.energy = energy
        ldata.size = size
        ldata.color = hex_rgba(color_hex)[:3]
        lobj = bpy.data.objects.new(name, ldata)
        bpy.context.collection.objects.link(lobj)
        lobj.location = loc
        direction = Vector(target) - Vector(loc)
        lobj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()

    add_area_light("KeyLight", (-3.2, -6.5, 7.2), (0.0, 0.5, 1.1), 620, 5.5, "#FFF7ED")
    add_area_light("FillLight", (6.2, -5.0, 4.6), (0.0, 0.5, 1.1), 320, 6.0, "#C4E0FF")
    add_area_light("RimLight", (0.0, 5.2, 6.0), (0.0, 0.0, 1.2), 340, 6.5, "#6CF0E4")

    cam_data = bpy.data.cameras.new("PreviewCam")
    cam_data.lens = 42
    cam_obj = bpy.data.objects.new("PreviewCam", cam_data)
    bpy.context.collection.objects.link(cam_obj)
    cam_obj.location = (0.0, -12.8, 2.55)
    cam_dir = Vector((0.0, 0.4, 1.32)) - cam_obj.location
    cam_obj.rotation_euler = cam_dir.to_track_quat("-Z", "Y").to_euler()
    scene.camera = cam_obj

    out_path.parent.mkdir(parents=True, exist_ok=True)
    scene.render.filepath = str(out_path)
    bpy.ops.render.render(write_still=True)
    print(f"Rendered studio preview: {out_path}")


if __name__ == "__main__":
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    if "--preview" in argv:
        idx = argv.index("--preview")
        preview_out = Path(argv[idx + 1])
        render_studio_preview(preview_out)
    else:
        build_observer()
        build_speaker_generic()
        build_speaker_left()
        build_speaker_right()
        build_vantage_pedestal()
        build_vantage_pedestal_tall()
        build_scale_rig()
        build_scale_pill_frame()
        build_marker_puck()
        build_evidence_orb()
        build_diorama_arch()
        build_diorama_foliage_left()
        build_diorama_foliage_right()
        build_diorama_cloud()
        build_apple_pink_lady()
        print("All 15 matte-clay diorama GLB models built and metadata-stripped.")
