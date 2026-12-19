"""Build stylised 3D models for Evaluating New Information (perspective.proteastar.com).

Run headless:
    blender -b --factory-startup --python tools/blender/build_models.py

Exports clean .glb files to assets/models/ and strips generator/author metadata.
Conventions: Blender +Z up, front facing -Y -> glTF +Y up, front facing +Z.
"""
import json
import math
import struct
from pathlib import Path

import bmesh
import bpy
from mathutils import Euler, Matrix, Vector

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "assets" / "models"
OUT.mkdir(parents=True, exist_ok=True)


def srgb_to_linear(c):
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def hex_rgba(hexstr, alpha=1.0):
    h = hexstr.lstrip("#")
    r, g, b = (int(h[i:i + 2], 16) / 255.0 for i in (0, 2, 4))
    return (srgb_to_linear(r), srgb_to_linear(g), srgb_to_linear(b), alpha)


def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def make_mat(name, hexstr, roughness=0.45, metallic=0.08, emission=None, emission_strength=0.0):
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = hex_rgba(hexstr)
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if emission is not None and emission_strength > 0:
        bsdf.inputs["Emission Color"].default_value = hex_rgba(emission)
        bsdf.inputs["Emission Strength"].default_value = emission_strength
    return mat


def add_mesh_obj(name, bm, mat, smooth=True):
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    if smooth:
        for p in mesh.polygons:
            p.use_smooth = True
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    obj.data.materials.append(mat)
    return obj


def make_lathe(name, profile_rz, segments, mat, smooth=True):
    """Revolve a list of (radius, z) points around the Z axis."""
    bm = bmesh.new()
    rings = []
    for r, z in profile_rz:
        if r <= 1e-5:
            v = bm.verts.new((0.0, 0.0, z))
            rings.append([v])
        else:
            ring = []
            for i in range(segments):
                a = 2.0 * math.pi * i / segments
                ring.append(bm.verts.new((r * math.cos(a), r * math.sin(a), z)))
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


def make_box(name, size_xyz, center_xyz, bevel=0.02, mat=None, smooth=False):
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    bmesh.ops.scale(bm, vec=Vector(size_xyz), verts=bm.verts)
    if bevel > 0:
        bmesh.ops.bevel(bm, geom=list(bm.edges), offset=bevel, segments=2, affect='EDGES', clamp_overlap=True)
    bmesh.ops.translate(bm, vec=Vector(center_xyz), verts=bm.verts)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return add_mesh_obj(name, bm, mat, smooth=smooth)


def make_sphere(name, radius, center_xyz, mat, segs=24, rings=16, scale_xyz=(1, 1, 1)):
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=segs, v_segments=rings, radius=radius)
    bmesh.ops.scale(bm, vec=Vector(scale_xyz), verts=bm.verts)
    bmesh.ops.translate(bm, vec=Vector(center_xyz), verts=bm.verts)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return add_mesh_obj(name, bm, mat, smooth=True)


def make_torus(name, major_r, minor_r, center_xyz, mat, major_seg=36, minor_seg=14, rot_euler=(0, 0, 0)):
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
    rot = Euler(rot_euler, 'XYZ').to_matrix()
    bmesh.ops.rotate(bm, matrix=rot, verts=bm.verts)
    bmesh.ops.translate(bm, vec=Vector(center_xyz), verts=bm.verts)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return add_mesh_obj(name, bm, mat, smooth=True)


def strip_glb_metadata(glb_path: Path):
    """Strip Blender generator string and extras from a GLB binary cleanly."""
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


def export_glb(filename):
    path = OUT / filename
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
    print(f"Exported {path.name} ({path.stat().st_size} bytes)")


# ---------------------------------------------------------------------------
# 1. Observer figure (calm, inclusive, modern sculpted figurine)
# ---------------------------------------------------------------------------
def build_observer():
    reset_scene()
    mat_body = make_mat("ObserverBody", "#E8EEF7", roughness=0.38, metallic=0.05)
    mat_cloak = make_mat("ObserverCloak", "#2C6B8E", roughness=0.45, metallic=0.08)
    mat_trim = make_mat("ObserverTrim", "#63D2C6", roughness=0.28, metallic=0.2, emission="#63D2C6", emission_strength=0.6)
    mat_eye = make_mat("ObserverEye", "#152036", roughness=0.2, metallic=0.1)

    # Sculpted rounded base + robe/torso
    profile = [
        (0.0, 0.0),
        (0.32, 0.0),
        (0.34, 0.06),
        (0.30, 0.25),
        (0.24, 0.58),
        (0.26, 0.86),
        (0.22, 1.02),
        (0.11, 1.08),
        (0.0, 1.10),
    ]
    make_lathe("ObserverTorso", profile, 32, mat_cloak)

    # Collar / calm luminous ring
    make_torus("ObserverCollar", 0.19, 0.032, (0, 0, 1.04), mat_trim, major_seg=32, minor_seg=12)

    # Head
    make_sphere("ObserverHead", 0.23, (0, 0, 1.34), mat_body, segs=28, rings=18, scale_xyz=(1.0, 0.96, 1.04))

    # Subtle eyes facing -Y (front in Blender -> +Z in Three.js)
    make_sphere("EyeL", 0.032, (-0.075, -0.205, 1.36), mat_eye, segs=14, rings=10)
    make_sphere("EyeR", 0.032, (0.075, -0.205, 1.36), mat_eye, segs=14, rings=10)

    # Subtle shoulder pads for silhouette warmth
    make_sphere("ShoulderL", 0.11, (-0.24, 0.0, 0.88), mat_cloak, segs=16, rings=12, scale_xyz=(0.9, 0.9, 1.1))
    make_sphere("ShoulderR", 0.11, (0.24, 0.0, 0.88), mat_cloak, segs=16, rings=12, scale_xyz=(0.9, 0.9, 1.1))

    # Footing ring
    make_torus("ObserverFootRing", 0.34, 0.025, (0, 0, 0.025), mat_trim, major_seg=36, minor_seg=10)

    export_glb("observer.glb")


# ---------------------------------------------------------------------------
# 2. Speaker / Voice figure (expressive leaning silhouette for Ch 5)
# ---------------------------------------------------------------------------
def build_speaker():
    reset_scene()
    mat_head = make_mat("SpeakerHead", "#F0E9DC", roughness=0.4, metallic=0.05)
    mat_body = make_mat("SpeakerBody", "#4E5D78", roughness=0.48, metallic=0.08)
    mat_accent = make_mat("SpeakerAccent", "#F2A93B", roughness=0.32, metallic=0.18, emission="#F2A93B", emission_strength=0.45)
    mat_eye = make_mat("SpeakerEye", "#152036", roughness=0.2, metallic=0.1)

    profile = [
        (0.0, 0.0),
        (0.28, 0.0),
        (0.29, 0.06),
        (0.23, 0.42),
        (0.25, 0.78),
        (0.20, 0.94),
        (0.10, 1.00),
        (0.0, 1.02),
    ]
    make_lathe("SpeakerTorso", profile, 28, mat_body)
    make_sphere("SpeakerHead", 0.21, (0, 0, 1.24), mat_head, segs=24, rings=16)
    make_sphere("SpeakerEyeL", 0.028, (-0.068, -0.19, 1.26), mat_eye, segs=12, rings=8)
    make_sphere("SpeakerEyeR", 0.028, (0.068, -0.19, 1.26), mat_eye, segs=12, rings=8)

    # Subtle voice-wave badge in front of chest
    make_torus("SpeakerBadge", 0.14, 0.025, (0, 0, 0.96), mat_accent, major_seg=28, minor_seg=10)
    make_box("SpeakerArmL", (0.11, 0.11, 0.36), (-0.27, -0.05, 0.72), bevel=0.04, mat=mat_body, smooth=True)
    make_box("SpeakerArmR", (0.11, 0.11, 0.36), (0.27, -0.05, 0.72), bevel=0.04, mat=mat_body, smooth=True)

    export_glb("speaker.glb")


# ---------------------------------------------------------------------------
# 3. Confidence Scale Rig (0% to 100% beam + end-posts + tick notches)
# ---------------------------------------------------------------------------
def build_scale_rig():
    reset_scene()
    mat_beam = make_mat("ScaleBeam", "#263450", roughness=0.32, metallic=0.35)
    mat_rail = make_mat("ScaleRail", "#7FA6D6", roughness=0.25, metallic=0.25, emission="#4A8FE7", emission_strength=0.35)
    mat_post_l = make_mat("ScalePostLeft", "#E88B5A", roughness=0.3, metallic=0.2, emission="#E88B5A", emission_strength=0.4)
    mat_post_r = make_mat("ScalePostRight", "#63D2C6", roughness=0.3, metallic=0.2, emission="#63D2C6", emission_strength=0.4)
    mat_tick = make_mat("ScaleTick", "#B8CBE6", roughness=0.3, metallic=0.2, emission="#B8CBE6", emission_strength=0.25)

    # Main horizontal beam spanning X = -3.38 to +3.38 (length 6.76) — leaving deliberate
    # open air gaps between the 0% post (-4.0) and 100% post (+4.0) so absolutes are never touched.
    make_box("MainBeam", (6.76, 0.34, 0.18), (0.0, 0.0, 0.65), bevel=0.04, mat=mat_beam, smooth=True)
    # Glowing top rail matching the inner active span
    make_box("TopRail", (6.68, 0.10, 0.05), (0.0, 0.0, 0.76), bevel=0.015, mat=mat_rail, smooth=True)
    # Crisp inner beam end-caps highlighting the intentional gap boundary
    make_box("InnerCapL", (0.09, 0.38, 0.24), (-3.38, 0.0, 0.65), bevel=0.02, mat=mat_tick, smooth=True)
    make_box("InnerCapR", (0.09, 0.38, 0.24), (3.38, 0.0, 0.65), bevel=0.02, mat=mat_tick, smooth=True)

    # Support legs tucked cleanly under the active inner beam
    for sx in (-2.75, 2.75):
        make_box(f"Leg_{sx}", (0.18, 0.24, 0.62), (sx, 0.0, 0.31), bevel=0.03, mat=mat_beam, smooth=True)
        make_box(f"Foot_{sx}", (0.42, 0.52, 0.06), (sx, 0.0, 0.03), bevel=0.02, mat=mat_beam, smooth=True)

    # Tall vertical end-posts at 0% (X=-4.0) and 100% (X=+4.0) — matching the scale boundary ticks
    make_box("EndPost0", (0.16, 0.38, 1.35), (-4.0, 0.0, 0.68), bevel=0.035, mat=mat_post_l, smooth=True)
    make_box("EndPost100", (0.16, 0.38, 1.35), (4.0, 0.0, 0.68), bevel=0.035, mat=mat_post_r, smooth=True)

    # Tick marks at 25%, 50%, 75%
    for idx, tx in enumerate((-2.0, 0.0, 2.0)):
        h = 0.34 if tx == 0.0 else 0.22
        make_box(f"Tick_{idx}", (0.07, 0.38, h), (tx, 0.0, 0.68), bevel=0.015, mat=mat_tick, smooth=True)

    export_glb("scale_rig.glb")


# ---------------------------------------------------------------------------
# 4. Confidence Marker Puck (rides along the 0%-100% beam)
# ---------------------------------------------------------------------------
def build_marker_puck():
    reset_scene()
    mat_core = make_mat("MarkerCore", "#F2A93B", roughness=0.22, metallic=0.25, emission="#F2A93B", emission_strength=0.75)
    mat_ring = make_mat("MarkerRing", "#E8EEF7", roughness=0.28, metallic=0.35)

    # Collar sleeve wrapping around beam
    make_box("MarkerCollar", (0.36, 0.48, 0.32), (0, 0, 0.65), bevel=0.06, mat=mat_ring, smooth=True)

    # Sculpted diamond beacon hovering just above the collar
    bm = bmesh.new()
    bmesh.ops.create_icosphere(bm, subdivisions=1, radius=0.26)
    bmesh.ops.scale(bm, vec=Vector((0.85, 0.85, 1.35)), verts=bm.verts)
    bmesh.ops.translate(bm, vec=Vector((0, 0, 1.24)), verts=bm.verts)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    add_mesh_obj("MarkerDiamond", bm, mat_core, smooth=False)

    # Halo ring around diamond
    make_torus("MarkerHalo", 0.34, 0.024, (0, 0, 1.24), mat_ring, major_seg=32, minor_seg=10)

    export_glb("marker_puck.glb")


# ---------------------------------------------------------------------------
# 5. Vantage Pedestal (the Observer's circle outside the confidence scale)
# ---------------------------------------------------------------------------
def build_vantage_pedestal():
    reset_scene()
    mat_base = make_mat("PedestalBase", "#1E2A42", roughness=0.38, metallic=0.3)
    mat_ring = make_mat("PedestalRing", "#63D2C6", roughness=0.25, metallic=0.2, emission="#63D2C6", emission_strength=0.65)

    profile = [
        (0.0, 0.0),
        (1.02, 0.0),
        (0.98, 0.07),
        (0.86, 0.11),
        (0.0, 0.11),
    ]
    make_lathe("PedestalDisc", profile, 48, mat_base)
    make_torus("PedestalOuterRing", 0.96, 0.035, (0, 0, 0.09), mat_ring, major_seg=48, minor_seg=12)
    make_torus("PedestalInnerRing", 0.62, 0.02, (0, 0, 0.115), mat_ring, major_seg=40, minor_seg=10)

    export_glb("vantage_pedestal.glb")


# ---------------------------------------------------------------------------
# 6. Evidence Orb (faceted crystal for incoming claims / studies / updates)
# ---------------------------------------------------------------------------
def build_evidence_orb():
    reset_scene()
    mat_orb = make_mat("EvidenceCrystal", "#9AC4F8", roughness=0.2, metallic=0.2, emission="#6AA9F5", emission_strength=0.55)
    mat_band = make_mat("EvidenceBand", "#E8EEF7", roughness=0.3, metallic=0.3)

    bm = bmesh.new()
    bmesh.ops.create_icosphere(bm, subdivisions=1, radius=0.22)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    add_mesh_obj("EvidenceGem", bm, mat_orb, smooth=False)
    make_torus("EvidenceRing", 0.29, 0.018, (0, 0, 0), mat_band, major_seg=28, minor_seg=8, rot_euler=(0.45, 0.2, 0))

    export_glb("evidence_orb.glb")


if __name__ == "__main__":
    build_observer()
    build_speaker()
    build_scale_rig()
    build_marker_puck()
    build_vantage_pedestal()
    build_evidence_orb()
    print("All 6 GLB models built and metadata-stripped.")
