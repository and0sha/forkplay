#!/usr/bin/env python3
"""
ForkPlay Multimodal Neural Embedder Worker (Zero-Stub Production Inference)
- Text embeddings: BAAI/bge-m3 (1024-D EN/RU/JA) with unsloth/bge-small-en-v1.5 fallback
- Vision + Cross-Modal Text embeddings: google/siglip-base-patch16-384 (768-D) or openai/clip-vit-base-patch32 (512-D)
- Pure-Python xml.etree.ElementTree + PIL.ImageDraw SVG rasterizer (no cairosvg/open_clip/timm)
"""

from __future__ import annotations

import os
import tempfile

os.environ.setdefault("TF_ENABLE_ONEDNN_OPTS", "0")
os.environ.setdefault("USE_TF", "0")
os.environ.setdefault("TRANSFORMERS_NO_TF", "1")
os.environ.setdefault("USE_TORCH", "1")
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
os.environ.setdefault("USERNAME", "forkplay")
os.environ.setdefault("USER", os.environ["USERNAME"])
os.environ.setdefault(
    "TORCHINDUCTOR_CACHE_DIR",
    os.path.join(tempfile.gettempdir(), "torchinductor_forkplay"),
)

import argparse
import base64
import binascii
import io
import json
import math
import re
import sys
import time
import xml.etree.ElementTree as ET
from typing import Any

import numpy as np
import torch
import torch.nn.functional as F
from PIL import Image, ImageDraw
from transformers import AutoConfig, AutoModel, AutoProcessor, AutoTokenizer, CLIPModel, SiglipModel

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stdin, "reconfigure"):
    sys.stdin.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

Image.MAX_IMAGE_PIXELS = 16_000_000

ALLOWED_RASTER_FORMATS = ["PNG", "JPEG", "WEBP", "GIF"]
MAX_SVG_BYTES = 6 * 1024 * 1024
MAX_RASTER_BYTES = 12 * 1024 * 1024
MAX_SVG_DEPTH = 32
MAX_SVG_ELEMENTS = 2_000
MAX_SVG_VERTICES = 20_000
MAX_SVG_STROKE_WIDTH = 64.0
MIN_SVG_SCALE = 0.01
MAX_SVG_SCALE = 100.0

MAX_RPC_LINE_BYTES = 16 * 1024 * 1024
MAX_RPC_BATCH_SIZE = 32
MAX_IMAGE_BASE64_BYTES = 16 * 1024 * 1024

NAMED_COLORS: dict[str, tuple[int, int, int, int]] = {
    "black": (0, 0, 0, 255),
    "white": (255, 255, 255, 255),
    "red": (255, 0, 0, 255),
    "green": (0, 128, 0, 255),
    "blue": (0, 0, 255, 255),
    "yellow": (255, 255, 0, 255),
    "cyan": (0, 255, 255, 255),
    "aqua": (0, 255, 255, 255),
    "magenta": (255, 0, 255, 255),
    "orange": (255, 165, 0, 255),
    "coral": (255, 127, 80, 255),
    "teal": (0, 128, 128, 255),
    "navy": (0, 0, 128, 255),
    "purple": (128, 0, 128, 255),
    "pink": (255, 192, 203, 255),
    "gold": (255, 215, 0, 255),
    "silver": (192, 192, 192, 255),
    "gray": (128, 128, 128, 255),
    "grey": (128, 128, 128, 255),
    "lime": (0, 255, 0, 255),
    "indigo": (75, 0, 130, 255),
    "violet": (238, 130, 238, 255),
    "brown": (165, 42, 42, 255),
    "transparent": (0, 0, 0, 0),
}


def _strip_ns(tag: str) -> str:
    if "}" in tag:
        return tag.split("}", 1)[1]
    return tag


def _parse_float(val: str | None, default: float = 0.0) -> float:
    if val is None:
        return default
    cleaned = re.sub(r"(px|pt|em|rem|%)+$", "", val.strip(), flags=re.IGNORECASE)
    try:
        num = float(cleaned)
        return num if math.isfinite(num) else default
    except ValueError:
        return default


def _parse_style(style_str: str | None) -> dict[str, str]:
    out: dict[str, str] = {}
    if not style_str:
        return out
    for part in style_str.split(";"):
        if ":" in part:
            k, v = part.split(":", 1)
            out[k.strip().lower()] = v.strip()
    return out


def _parse_color(
    raw: str | None,
    gradients: dict[str, tuple[int, int, int, int]],
    opacity: float = 1.0,
) -> tuple[int, int, int, int] | None:
    if not raw:
        return None
    if not math.isfinite(opacity):
        opacity = 1.0
    opacity = max(0.0, min(1.0, opacity))
    s = raw.strip()
    if not s or s.lower() == "none":
        return None
    if s.startswith("url("):
        m = re.search(r"#([A-Za-z0-9_-]+)", s)
        if m and m.group(1) in gradients:
            r, g, b, a = gradients[m.group(1)]
            return (r, g, b, max(0, min(255, int(a * opacity))))
        return (120, 140, 160, max(0, min(255, int(255 * opacity))))
    low = s.lower()
    if low in NAMED_COLORS:
        r, g, b, a = NAMED_COLORS[low]
        return (r, g, b, max(0, min(255, int(a * opacity))))
    if s.startswith("#"):
        h = s[1:]
        try:
            if len(h) == 3:
                r, g, b = int(h[0] * 2, 16), int(h[1] * 2, 16), int(h[2] * 2, 16)
                return (r, g, b, max(0, min(255, int(255 * opacity))))
            if len(h) == 6:
                r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
                return (r, g, b, max(0, min(255, int(255 * opacity))))
            if len(h) == 8:
                r, g, b, a = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), int(h[6:8], 16)
                return (r, g, b, max(0, min(255, int(a * opacity))))
        except ValueError:
            return None
        return None
    m_rgb = re.match(
        r"rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([0-9.]+))?\s*\)",
        low,
    )
    if m_rgb:
        try:
            r = max(0, min(255, int(m_rgb.group(1))))
            g = max(0, min(255, int(m_rgb.group(2))))
            b = max(0, min(255, int(m_rgb.group(3))))
            a_f = float(m_rgb.group(4)) if m_rgb.group(4) is not None else 1.0
        except ValueError:
            return None
        if not math.isfinite(a_f):
            a_f = 1.0
        a_f = max(0.0, min(1.0, a_f))
        return (r, g, b, max(0, min(255, int(255 * a_f * opacity))))
    return None


def _clamp_scale_component(val: float) -> float:
    if not math.isfinite(val):
        return 1.0
    sign = -1.0 if val < 0 else 1.0
    mag = max(MIN_SVG_SCALE, min(MAX_SVG_SCALE, abs(val)))
    return sign * mag


def _parse_transform(transform_str: str | None) -> tuple[float, float, float, float]:
    tx, ty, sx, sy = 0.0, 0.0, 1.0, 1.0
    if not transform_str:
        return tx, ty, sx, sy
    for m in re.finditer(r"translate\(\s*([^)]+)\)", transform_str):
        nums: list[float] = []
        for x in re.findall(r"[-+]?(?:\d*\.\d+|\d+)", m.group(1)):
            try:
                v = float(x)
                if math.isfinite(v):
                    nums.append(v)
            except ValueError:
                continue
        if len(nums) >= 1:
            tx += nums[0]
        if len(nums) >= 2:
            ty += nums[1]
    for m in re.finditer(r"scale\(\s*([^)]+)\)", transform_str):
        nums = []
        for x in re.findall(r"[-+]?(?:\d*\.\d+|\d+)", m.group(1)):
            try:
                v = float(x)
                if math.isfinite(v):
                    nums.append(v)
            except ValueError:
                continue
        if len(nums) == 1:
            sx = _clamp_scale_component(sx * nums[0])
            sy = _clamp_scale_component(sy * nums[0])
        elif len(nums) >= 2:
            sx = _clamp_scale_component(sx * nums[0])
            sy = _clamp_scale_component(sy * nums[1])
    return tx, ty, sx, sy


def _parse_points(
    points_str: str | None,
    max_vertices: int = MAX_SVG_VERTICES,
) -> list[tuple[float, float]]:
    if not points_str:
        return []
    raw_nums = re.findall(r"[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?", points_str)
    if len(raw_nums) // 2 > max_vertices:
        raise ValueError(f"SVG vertex count exceeds limit ({MAX_SVG_VERTICES})")
    nums: list[float] = []
    for x in raw_nums:
        try:
            v = float(x)
            nums.append(v if math.isfinite(v) else 0.0)
        except ValueError:
            nums.append(0.0)
    pts: list[tuple[float, float]] = []
    for i in range(0, len(nums) - 1, 2):
        pts.append((nums[i], nums[i + 1]))
    return pts


def _parse_svg_path(
    d: str,
    max_vertices: int = MAX_SVG_VERTICES,
) -> list[list[tuple[float, float]]]:
    tokens = re.findall(r"[A-Za-z]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?", d)
    subpaths: list[list[tuple[float, float]]] = []
    current: list[tuple[float, float]] = []
    cx, cy = 0.0, 0.0
    sx, sy = 0.0, 0.0
    cmd = ""
    i = 0
    vertex_count = 0

    def add_point(px: float, py: float) -> None:
        nonlocal vertex_count
        vertex_count += 1
        if vertex_count > max_vertices:
            raise ValueError(f"SVG vertex count exceeds limit ({MAX_SVG_VERTICES})")
        current.append((px, py))

    def next_num() -> float:
        nonlocal i
        val = float(tokens[i])
        i += 1
        return val if math.isfinite(val) else 0.0

    while i < len(tokens):
        tok = tokens[i]
        if tok.isalpha():
            cmd = tok
            i += 1
            if cmd in ("Z", "z"):
                if current:
                    add_point(sx, sy)
                    subpaths.append(current)
                    current = []
                cx, cy = sx, sy
            continue

        if not cmd:
            i += 1
            continue

        try:
            if cmd == "M":
                cx, cy = next_num(), next_num()
                if current:
                    subpaths.append(current)
                    current = []
                add_point(cx, cy)
                sx, sy = cx, cy
                cmd = "L"
            elif cmd == "m":
                cx += next_num()
                cy += next_num()
                if current:
                    subpaths.append(current)
                    current = []
                add_point(cx, cy)
                sx, sy = cx, cy
                cmd = "l"
            elif cmd == "L":
                cx, cy = next_num(), next_num()
                add_point(cx, cy)
            elif cmd == "l":
                cx += next_num()
                cy += next_num()
                add_point(cx, cy)
            elif cmd == "H":
                cx = next_num()
                add_point(cx, cy)
            elif cmd == "h":
                cx += next_num()
                add_point(cx, cy)
            elif cmd == "V":
                cy = next_num()
                add_point(cx, cy)
            elif cmd == "v":
                cy += next_num()
                add_point(cx, cy)
            elif cmd == "C":
                _ = next_num(), next_num(), next_num(), next_num()
                cx, cy = next_num(), next_num()
                add_point(cx, cy)
            elif cmd == "c":
                _ = next_num(), next_num(), next_num(), next_num()
                cx += next_num()
                cy += next_num()
                add_point(cx, cy)
            elif cmd in ("S", "Q"):
                _ = next_num(), next_num()
                cx, cy = next_num(), next_num()
                add_point(cx, cy)
            elif cmd in ("s", "q"):
                _ = next_num(), next_num()
                cx += next_num()
                cy += next_num()
                add_point(cx, cy)
            elif cmd == "T":
                cx, cy = next_num(), next_num()
                add_point(cx, cy)
            elif cmd == "t":
                cx += next_num()
                cy += next_num()
                add_point(cx, cy)
            elif cmd == "A":
                _ = next_num(), next_num(), next_num(), next_num(), next_num()
                cx, cy = next_num(), next_num()
                add_point(cx, cy)
            elif cmd == "a":
                _ = next_num(), next_num(), next_num(), next_num(), next_num()
                cx += next_num()
                cy += next_num()
                add_point(cx, cy)
            else:
                i += 1
        except (IndexError, ValueError):
            break

    if current:
        subpaths.append(current)
    return subpaths


def _validate_svg_tree(root: ET.Element) -> None:
    forbidden_tags = {"script", "foreignobject", "iframe", "object", "embed"}
    stack: list[tuple[ET.Element, int]] = [(root, 0)]
    elem_count = 0
    while stack:
        elem, depth = stack.pop()
        if depth > MAX_SVG_DEPTH:
            raise ValueError(f"SVG nesting depth exceeds limit ({MAX_SVG_DEPTH})")
        elem_count += 1
        if elem_count > MAX_SVG_ELEMENTS:
            raise ValueError(f"SVG element count exceeds limit ({MAX_SVG_ELEMENTS})")
        local_tag = elem.tag.split("}")[-1].lower()
        if local_tag in forbidden_tags:
            raise ValueError(f"Unsafe SVG element rejected: {local_tag}")
        for attr_name, attr_val in elem.attrib.items():
            local_attr = attr_name.split("}")[-1].lower()
            if local_attr.startswith("on") or "javascript:" in attr_val.lower():
                raise ValueError(f"Unsafe SVG attribute rejected: {local_attr}")
        for child in elem:
            stack.append((child, depth + 1))


def rasterize_svg_bytes(svg_bytes: bytes, canvas_size: int = 384) -> Image.Image:
    if len(svg_bytes) == 0 or len(svg_bytes) > MAX_SVG_BYTES:
        raise ValueError(f"SVG byte size must be 1..{MAX_SVG_BYTES}")

    try:
        text = svg_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError("Invalid UTF-8 in SVG payload") from exc

    if re.search(
        r"<(?:[a-z0-9_-]+:)?(?:script|foreignobject|iframe|object|embed)\b",
        text,
        re.IGNORECASE,
    ):
        raise ValueError("Unsafe SVG tag rejected")
    if re.search(r"<!(?:entity|doctype)\b", text, re.IGNORECASE):
        raise ValueError("Unsafe SVG declaration rejected")
    if re.search(r"javascript\s*:", text, re.IGNORECASE) or re.search(
        r"[\s\"'/]on[a-z]+\s*=", text, re.IGNORECASE
    ):
        raise ValueError("Unsafe SVG script URI or event handler rejected")

    try:
        root = ET.fromstring(text)
    except ET.ParseError as exc:
        raise ValueError(f"Malformed SVG XML: {exc}") from exc

    if _strip_ns(root.tag).lower() != "svg":
        raise ValueError("Root element is not <svg>")

    _validate_svg_tree(root)

    vb_raw = root.attrib.get("viewBox")
    if vb_raw:
        vb_nums: list[float] = []
        for x in re.findall(r"[-+]?(?:\d*\.\d+|\d+)", vb_raw):
            try:
                v = float(x)
                if math.isfinite(v):
                    vb_nums.append(v)
            except ValueError:
                continue
        if len(vb_nums) >= 4 and vb_nums[2] > 0 and vb_nums[3] > 0:
            vb_x, vb_y, vb_w, vb_h = vb_nums[0], vb_nums[1], vb_nums[2], vb_nums[3]
        else:
            vb_x, vb_y, vb_w, vb_h = 0.0, 0.0, 100.0, 100.0
    else:
        vb_x, vb_y = 0.0, 0.0
        vb_w = max(1.0, _parse_float(root.attrib.get("width"), 100.0))
        vb_h = max(1.0, _parse_float(root.attrib.get("height"), 100.0))

    scale = max(MIN_SVG_SCALE, min(MAX_SVG_SCALE, min(canvas_size / vb_w, canvas_size / vb_h)))
    pad_x = (canvas_size - vb_w * scale) * 0.5
    pad_y = (canvas_size - vb_h * scale) * 0.5

    gradients: dict[str, tuple[int, int, int, int]] = {}
    for elem in root.iter():
        tag = _strip_ns(elem.tag).lower()
        if tag in ("lineargradient", "radialgradient"):
            gid = elem.attrib.get("id")
            if gid:
                for child in elem:
                    if _strip_ns(child.tag).lower() == "stop":
                        st = _parse_style(child.attrib.get("style"))
                        col_str = child.attrib.get("stop-color") or st.get("stop-color")
                        col = _parse_color(col_str, gradients, 1.0)
                        if col:
                            gradients[gid] = col
                            break

    img = Image.new("RGBA", (canvas_size, canvas_size), (24, 26, 29, 255))
    draw = ImageDraw.Draw(img, "RGBA")
    total_vertices = 0

    def consume_vertices(count: int) -> None:
        nonlocal total_vertices
        total_vertices += count
        if total_vertices > MAX_SVG_VERTICES:
            raise ValueError(f"SVG vertex count exceeds limit ({MAX_SVG_VERTICES})")

    def to_px(x: float, y: float, tx: float, ty: float, sx: float, sy: float) -> tuple[float, float]:
        gx = x * sx + tx
        gy = y * sy + ty
        return ((gx - vb_x) * scale + pad_x, (gy - vb_y) * scale + pad_y)

    def render_elem(
        elem: ET.Element,
        parent_fill: str | None,
        parent_stroke: str | None,
        parent_opacity: float,
        tx: float,
        ty: float,
        sx: float,
        sy: float,
        depth: int,
    ) -> None:
        if depth > MAX_SVG_DEPTH:
            raise ValueError(f"SVG nesting depth exceeds limit ({MAX_SVG_DEPTH})")

        tag = _strip_ns(elem.tag).lower()
        if tag in ("defs", "lineargradient", "radialgradient", "clippath", "mask", "title", "desc"):
            return

        style = _parse_style(elem.attrib.get("style"))
        local_tx, local_ty, local_sx, local_sy = _parse_transform(elem.attrib.get("transform"))
        ntx = tx + local_tx * sx
        nty = ty + local_ty * sy
        nsx = _clamp_scale_component(sx * local_sx)
        nsy = _clamp_scale_component(sy * local_sy)

        local_op = max(0.0, min(1.0, _parse_float(elem.attrib.get("opacity") or style.get("opacity"), 1.0)))
        opacity = max(0.0, min(1.0, parent_opacity * local_op))
        fill_attr = elem.attrib.get("fill") or style.get("fill") or parent_fill
        stroke_attr = elem.attrib.get("stroke") or style.get("stroke") or parent_stroke
        fill_op = max(0.0, min(1.0, _parse_float(elem.attrib.get("fill-opacity") or style.get("fill-opacity"), 1.0)))
        stroke_op = max(0.0, min(1.0, _parse_float(elem.attrib.get("stroke-opacity") or style.get("stroke-opacity"), 1.0)))

        raw_sw = max(
            0.0,
            min(
                MAX_SVG_STROKE_WIDTH,
                _parse_float(elem.attrib.get("stroke-width") or style.get("stroke-width"), 1.0),
            ),
        )
        eff_sw = raw_sw * scale * min(abs(nsx), abs(nsy))
        sw = 0 if raw_sw <= 0.0 else max(1, min(int(MAX_SVG_STROKE_WIDTH), int(round(eff_sw))))

        fill_col = _parse_color(fill_attr, gradients, opacity * fill_op)
        stroke_col = None if sw == 0 else _parse_color(stroke_attr, gradients, opacity * stroke_op)

        if tag == "rect":
            x = _parse_float(elem.attrib.get("x"), 0.0)
            y = _parse_float(elem.attrib.get("y"), 0.0)
            w = _parse_float(elem.attrib.get("width"), 0.0)
            h = _parse_float(elem.attrib.get("height"), 0.0)
            if w > 0 and h > 0:
                consume_vertices(4)
                p0 = to_px(x, y, ntx, nty, nsx, nsy)
                p1 = to_px(x + w, y + h, ntx, nty, nsx, nsy)
                rx = max(0.0, _parse_float(elem.attrib.get("rx") or elem.attrib.get("ry"), 0.0) * scale)
                box = [min(p0[0], p1[0]), min(p0[1], p1[1]), max(p0[0], p1[0]), max(p0[1], p1[1])]
                if rx > 0.5:
                    draw.rounded_rectangle(box, radius=rx, fill=fill_col, outline=stroke_col, width=sw if stroke_col else 0)
                else:
                    draw.rectangle(box, fill=fill_col, outline=stroke_col, width=sw if stroke_col else 0)
        elif tag == "circle":
            cx = _parse_float(elem.attrib.get("cx"), 0.0)
            cy = _parse_float(elem.attrib.get("cy"), 0.0)
            r = _parse_float(elem.attrib.get("r"), 0.0)
            if r > 0:
                consume_vertices(4)
                p0 = to_px(cx - r, cy - r, ntx, nty, nsx, nsy)
                p1 = to_px(cx + r, cy + r, ntx, nty, nsx, nsy)
                box = [min(p0[0], p1[0]), min(p0[1], p1[1]), max(p0[0], p1[0]), max(p0[1], p1[1])]
                draw.ellipse(box, fill=fill_col, outline=stroke_col, width=sw if stroke_col else 0)
        elif tag == "ellipse":
            cx = _parse_float(elem.attrib.get("cx"), 0.0)
            cy = _parse_float(elem.attrib.get("cy"), 0.0)
            rx = _parse_float(elem.attrib.get("rx"), 0.0)
            ry = _parse_float(elem.attrib.get("ry"), 0.0)
            if rx > 0 and ry > 0:
                consume_vertices(4)
                p0 = to_px(cx - rx, cy - ry, ntx, nty, nsx, nsy)
                p1 = to_px(cx + rx, cy + ry, ntx, nty, nsx, nsy)
                box = [min(p0[0], p1[0]), min(p0[1], p1[1]), max(p0[0], p1[0]), max(p0[1], p1[1])]
                draw.ellipse(box, fill=fill_col, outline=stroke_col, width=sw if stroke_col else 0)
        elif tag == "line":
            x1 = _parse_float(elem.attrib.get("x1"), 0.0)
            y1 = _parse_float(elem.attrib.get("y1"), 0.0)
            x2 = _parse_float(elem.attrib.get("x2"), 0.0)
            y2 = _parse_float(elem.attrib.get("y2"), 0.0)
            if stroke_col:
                consume_vertices(2)
                p0 = to_px(x1, y1, ntx, nty, nsx, nsy)
                p1 = to_px(x2, y2, ntx, nty, nsx, nsy)
                draw.line([p0, p1], fill=stroke_col, width=sw)
        elif tag == "polygon":
            remaining = MAX_SVG_VERTICES - total_vertices
            pts = [to_px(px, py, ntx, nty, nsx, nsy) for px, py in _parse_points(elem.attrib.get("points"), max_vertices=remaining)]
            consume_vertices(len(pts))
            if len(pts) >= 3:
                draw.polygon(pts, fill=fill_col, outline=stroke_col, width=sw if stroke_col else 0)
        elif tag == "polyline":
            remaining = MAX_SVG_VERTICES - total_vertices
            pts = [to_px(px, py, ntx, nty, nsx, nsy) for px, py in _parse_points(elem.attrib.get("points"), max_vertices=remaining)]
            consume_vertices(len(pts))
            if len(pts) >= 2 and stroke_col:
                draw.line(pts, fill=stroke_col, width=sw)
        elif tag == "path":
            d = elem.attrib.get("d", "")
            remaining = MAX_SVG_VERTICES - total_vertices
            for sub in _parse_svg_path(d, max_vertices=remaining):
                consume_vertices(len(sub))
                pts = [to_px(px, py, ntx, nty, nsx, nsy) for px, py in sub]
                if len(pts) >= 3 and fill_col:
                    draw.polygon(pts, fill=fill_col, outline=stroke_col, width=sw if stroke_col else 0)
                elif len(pts) >= 2 and stroke_col:
                    draw.line(pts, fill=stroke_col, width=sw)

        for child in elem:
            render_elem(child, fill_attr, stroke_attr, opacity, ntx, nty, nsx, nsy, depth + 1)

    for child in root:
        render_elem(child, root.attrib.get("fill", "#000000"), root.attrib.get("stroke"), 1.0, 0.0, 0.0, 1.0, 1.0, 1)

    return img.convert("RGB")


def decode_image_bytes(raw_bytes: bytes, mime_type: str | None = None) -> Image.Image:
    if len(raw_bytes) == 0 or len(raw_bytes) > MAX_RASTER_BYTES:
        raise ValueError(f"Image byte length must be 1..{MAX_RASTER_BYTES}")

    head = raw_bytes[:512].decode("utf-8", errors="ignore").lower()
    is_svg = (mime_type and "svg" in mime_type.lower()) or ("<svg" in head)
    if is_svg:
        return rasterize_svg_bytes(raw_bytes)

    try:
        with Image.open(io.BytesIO(raw_bytes), formats=ALLOWED_RASTER_FORMATS) as opened:
            opened.load()
            return opened.convert("RGB")
    except Exception as exc:
        raise ValueError(f"Failed to decode raster image: {exc}") from exc


def extract_palette_and_style(img: Image.Image) -> tuple[list[str], list[str]]:
    small = img.resize((32, 32), Image.Resampling.BILINEAR)
    arr = np.asarray(small, dtype=np.float32) / 255.0
    r = arr[:, :, 0]
    g = arr[:, :, 1]
    b = arr[:, :, 2]

    lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
    max_c = np.maximum(np.maximum(r, g), b)
    min_c = np.minimum(np.minimum(r, g), b)
    sat = np.where(max_c > 1e-6, (max_c - min_c) / np.maximum(max_c, 1e-6), 0.0)
    warmth = (r - b + 1.0) * 0.5

    mean_lum = float(np.mean(lum))
    contrast = float(min(1.0, np.std(lum) * 2.0))
    mean_sat = float(np.mean(sat))
    mean_warmth = float(np.mean(warmth))

    # Quantize 4-bit-per-channel color buckets for dominant palette
    u8 = np.asarray(small, dtype=np.uint8).reshape(-1, 3)
    buckets: dict[int, list[Any]] = {}
    for px in u8:
        key = (int(px[0] >> 4) << 8) | (int(px[1] >> 4) << 4) | int(px[2] >> 4)
        entry = buckets.get(key)
        if entry is None:
            buckets[key] = [1, int(px[0]), int(px[1]), int(px[2])]
        else:
            entry[0] += 1
            entry[1] += int(px[0])
            entry[2] += int(px[1])
            entry[3] += int(px[2])

    sorted_buckets = sorted(buckets.values(), key=lambda x: x[0], reverse=True)
    palette: list[str] = []
    for cnt, rs, gs, bs in sorted_buckets:
        hx = f"#{int(round(rs / cnt)):02x}{int(round(gs / cnt)):02x}{int(round(bs / cnt)):02x}"
        if hx not in palette:
            palette.append(hx)
        if len(palette) >= 4:
            break
    if not palette:
        palette.append("#181a1d")

    style_tags: list[str] = []
    if mean_lum < 0.32:
        style_tags.append("dark")
    elif mean_lum > 0.68:
        style_tags.append("bright")

    if mean_sat > 0.55:
        style_tags.append("vibrant")
    elif mean_sat > 0.22 and mean_lum > 0.55:
        style_tags.append("pastel")
    elif mean_sat < 0.16:
        style_tags.append("muted")

    if mean_warmth > 0.56:
        style_tags.append("warm")
    elif mean_warmth < 0.44:
        style_tags.append("cool")

    if contrast > 0.45:
        style_tags.append("high-contrast")

    return palette, style_tags


class NeuralEmbedderEngine:
    def __init__(self, text_model_id: str | None = None, vision_model_id: str | None = None) -> None:
        self.device = "cuda" if torch.cuda.is_available() else "cpu"
        self.cuda_available = bool(torch.cuda.is_available())

        requested_text = text_model_id or os.environ.get("NEURAL_TEXT_MODEL") or "BAAI/bge-m3"
        text_candidates = list(dict.fromkeys([requested_text, "BAAI/bge-m3", "unsloth/bge-small-en-v1.5"]))

        self.text_model_id = ""
        self.text_tokenizer: Any = None
        self.text_model: Any = None
        self.text_dim = 0

        last_text_err: Exception | None = None
        for cand in text_candidates:
            try:
                tok = AutoTokenizer.from_pretrained(cand)
                mdl = AutoModel.from_pretrained(cand).to(self.device)
                mdl.eval()
                self.text_tokenizer = tok
                self.text_model = mdl
                self.text_model_id = cand
                self.text_dim = int(mdl.config.hidden_size)
                break
            except Exception as exc:
                last_text_err = exc

        if self.text_model is None:
            raise RuntimeError(f"Unable to load any neural text model ({text_candidates}): {last_text_err}")

        requested_vision = vision_model_id or os.environ.get("NEURAL_VISION_MODEL") or "google/siglip-base-patch16-384"
        vision_candidates = list(dict.fromkeys([requested_vision, "google/siglip-base-patch16-384", "openai/clip-vit-base-patch32"]))

        self.vision_model_id = ""
        self.vision_processor: Any = None
        self.vision_model: Any = None
        self.vision_is_siglip = False
        self.vision_dim = 0

        last_vision_err: Exception | None = None
        for cand in vision_candidates:
            try:
                cfg = AutoConfig.from_pretrained(cand)
                model_type = getattr(cfg, "model_type", "").lower()
                is_siglip = "siglip" in model_type or "siglip" in cand.lower()
                proc = AutoProcessor.from_pretrained(cand)
                if is_siglip:
                    v_mdl = SiglipModel.from_pretrained(cand).to(self.device)
                    proj_dim = int(getattr(cfg.text_config, "hidden_size", getattr(cfg, "projection_dim", 768)))
                else:
                    v_mdl = CLIPModel.from_pretrained(cand).to(self.device)
                    proj_dim = int(getattr(cfg, "projection_dim", 512))
                v_mdl.eval()
                self.vision_processor = proc
                self.vision_model = v_mdl
                self.vision_model_id = cand
                self.vision_is_siglip = is_siglip
                self.vision_dim = proj_dim
                break
            except Exception as exc:
                last_vision_err = exc

        if self.vision_model is None:
            raise RuntimeError(f"Unable to load any neural vision model ({vision_candidates}): {last_vision_err}")

    def health_info(self) -> dict[str, Any]:
        return {
            "ok": True,
            "device": self.device,
            "cudaAvailable": self.cuda_available,
            "textModel": self.text_model_id,
            "textDim": self.text_dim,
            "visionModel": self.vision_model_id,
            "visionDim": self.vision_dim,
        }

    @torch.inference_mode()
    def embed_texts(self, texts: list[str]) -> dict[str, Any]:
        if not texts:
            raise ValueError("texts must be a non-empty list")
        t0 = time.perf_counter()
        cleaned = [t.strip() if t and t.strip() else "game" for t in texts]
        encoded = self.text_tokenizer(
            cleaned,
            padding=True,
            truncation=True,
            max_length=512,
            return_tensors="pt",
        ).to(self.device)
        outputs = self.text_model(**encoded)
        if "bge" in self.text_model_id.lower():
            pooled = outputs.last_hidden_state[:, 0]
        else:
            mask = encoded["attention_mask"].unsqueeze(-1).expand(outputs.last_hidden_state.size()).float()
            pooled = (outputs.last_hidden_state * mask).sum(dim=1) / torch.clamp(mask.sum(dim=1), min=1e-9)

        normalized = F.normalize(pooled.float(), p=2, dim=-1)
        vectors = [[round(float(x), 7) for x in row] for row in normalized.cpu().tolist()]
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        return {
            "vectors": vectors,
            "model": self.text_model_id,
            "dim": len(vectors[0]),
            "device": self.device,
            "runtimeMs": elapsed_ms,
        }

    @torch.inference_mode()
    def embed_image(self, raw_bytes: bytes, mime_type: str | None = None) -> dict[str, Any]:
        t0 = time.perf_counter()
        img = decode_image_bytes(raw_bytes, mime_type)
        palette, style_tags = extract_palette_and_style(img)
        inputs = self.vision_processor(images=img, return_tensors="pt").to(self.device)
        feats = self.vision_model.get_image_features(**inputs)
        normalized = F.normalize(feats.float(), p=2, dim=-1)
        vector = [round(float(x), 7) for x in normalized[0].cpu().tolist()]
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        return {
            "vector": vector,
            "model": self.vision_model_id,
            "dim": len(vector),
            "device": self.device,
            "runtimeMs": elapsed_ms,
            "width": img.width,
            "height": img.height,
            "palette": palette,
            "styleTags": style_tags,
        }

    @torch.inference_mode()
    def embed_clip_texts(self, texts: list[str]) -> dict[str, Any]:
        if not texts:
            raise ValueError("texts must be a non-empty list")
        t0 = time.perf_counter()
        cleaned = [t.strip() if t and t.strip() else "game screenshot" for t in texts]
        pad_mode = "max_length" if self.vision_is_siglip else True
        inputs = self.vision_processor(
            text=cleaned,
            padding=pad_mode,
            truncation=True,
            return_tensors="pt",
        ).to(self.device)
        feats = self.vision_model.get_text_features(**inputs)
        normalized = F.normalize(feats.float(), p=2, dim=-1)
        vectors = [[round(float(x), 7) for x in row] for row in normalized.cpu().tolist()]
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        return {
            "vectors": vectors,
            "model": self.vision_model_id,
            "dim": len(vectors[0]),
            "device": self.device,
            "runtimeMs": elapsed_ms,
        }


def _l2_norm(vec: list[float]) -> float:
    return math.sqrt(sum(x * x for x in vec))


def _cosine(a: list[float], b: list[float]) -> float:
    return sum(x * y for x, y in zip(a, b))


def run_self_test() -> int:
    engine = NeuralEmbedderEngine()
    health = engine.health_info()

    # 1. Multilingual EN / RU / JA text inference
    text_res = engine.embed_texts([
        "sunlit underwater coral reef with sea turtle",
        "подводный коралловый риф с черепахой",
        "太陽の光が差し込むサンゴ礁とウミガメの水中探索",
        "brutalist industrial steel factory logistics simulator",
    ])
    vecs = text_res["vectors"]
    norms = [_l2_norm(v) for v in vecs]
    for n in norms:
        if abs(n - 1.0) > 1e-3:
            raise AssertionError(f"Text embedding L2 norm out of range: {n}")

    sim_en_ru = _cosine(vecs[0], vecs[1])
    sim_en_ja = _cosine(vecs[0], vecs[2])
    sim_en_unrelated = _cosine(vecs[0], vecs[3])
    if sim_en_ru <= sim_en_unrelated:
        raise AssertionError(
            f"Expected EN-RU coral similarity ({sim_en_ru:.4f}) > unrelated ({sim_en_unrelated:.4f})"
        )

    # 2. Synthetic PNG inference
    png_img = Image.new("RGB", (128, 128), (12, 120, 175))
    png_draw = ImageDraw.Draw(png_img)
    png_draw.ellipse([24, 30, 104, 100], fill=(255, 118, 72))
    png_buf = io.BytesIO()
    png_img.save(png_buf, format="PNG")
    png_res = engine.embed_image(png_buf.getvalue(), "image/png")
    png_norm = _l2_norm(png_res["vector"])
    if abs(png_norm - 1.0) > 1e-3:
        raise AssertionError(f"PNG embedding L2 norm out of range: {png_norm}")

    # 3. Synthetic SVG rasterization + inference
    svg_bytes = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120">'
        '<rect width="120" height="120" fill="#182038"/>'
        '<circle cx="60" cy="60" r="36" fill="#ff7f50" stroke="#ffd400" stroke-width="4"/>'
        '<path d="M18 90 L60 72 L102 90 Z" fill="#0b6b49"/>'
        "</svg>"
    ).encode("utf-8")
    svg_res = engine.embed_image(svg_bytes, "image/svg+xml")
    svg_norm = _l2_norm(svg_res["vector"])
    if abs(svg_norm - 1.0) > 1e-3:
        raise AssertionError(f"SVG embedding L2 norm out of range: {svg_norm}")

    # 4. Cross-modal text inference
    clip_text_res = engine.embed_clip_texts(["orange coral circle on deep blue ocean background"])
    clip_norm = _l2_norm(clip_text_res["vectors"][0])
    if abs(clip_norm - 1.0) > 1e-3:
        raise AssertionError(f"Cross-modal text L2 norm out of range: {clip_norm}")

    # 5. Security regression checks (HIGH-07 & HIGH-08)
    # 5a. Deep SVG (>32 levels) must be rejected cleanly
    deep_open = "".join("<g>" for _ in range(MAX_SVG_DEPTH + 3))
    deep_close = "".join("</g>" for _ in range(MAX_SVG_DEPTH + 3))
    deep_svg = f'<svg xmlns="http://www.w3.org/2000/svg">{deep_open}<rect width="10" height="10"/>{deep_close}</svg>'.encode("utf-8")
    try:
        rasterize_svg_bytes(deep_svg)
        raise AssertionError("Deep SVG (>32 levels) should have been rejected")
    except ValueError as exc:
        if "depth" not in str(exc).lower():
            raise AssertionError(f"Unexpected error for deep SVG: {exc}") from exc

    # 5b. Negative scale(-1), huge stroke-width, and invalid color strings must not crash
    neg_scale_svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">'
        '<g transform="translate(100, 100) scale(-1)">'
        '<circle cx="50" cy="50" r="20" fill="#zzzzzz" stroke="rgba(255,0,0,1.2.3)" stroke-width="99999"/>'
        '<ellipse cx="30" cy="30" rx="10" ry="5" fill="#ff5500"/>'
        '<rect x="10" y="10" width="20" height="20" fill="coral" stroke-width="0"/>'
        "</g></svg>"
    ).encode("utf-8")
    neg_img = rasterize_svg_bytes(neg_scale_svg)
    if neg_img.size != (384, 384):
        raise AssertionError(f"Unexpected rasterized size for negative scale SVG: {neg_img.size}")

    # 5c. Excessive vertex count (>20_000) must be rejected cleanly
    many_pts = " ".join(f"{i % 100},{(i * 3) % 100}" for i in range(MAX_SVG_VERTICES + 50))
    poly_svg = f'<svg xmlns="http://www.w3.org/2000/svg"><polygon points="{many_pts}" fill="#ff0000"/></svg>'.encode("utf-8")
    try:
        rasterize_svg_bytes(poly_svg)
        raise AssertionError("Excessive vertex count SVG should have been rejected")
    except ValueError as exc:
        if "vertex" not in str(exc).lower():
            raise AssertionError(f"Unexpected error for excessive vertices SVG: {exc}") from exc

    # 5d. Oversized RPC stdin line rejection check without unbounded buffering
    oversized_stream = io.BytesIO(b"A" * 1024 + b"\n" + json.dumps({"id": "ok", "method": "health"}).encode("utf-8") + b"\n")
    line1, too_big1 = read_bounded_rpc_line(oversized_stream, max_bytes=256)
    if not too_big1 or line1 is not None:
        raise AssertionError("Expected oversized RPC line to be rejected")
    line2, too_big2 = read_bounded_rpc_line(oversized_stream, max_bytes=256)
    if too_big2 or not line2 or json.loads(line2).get("id") != "ok":
        raise AssertionError("Expected subsequent valid RPC line to parse cleanly after draining oversized line")

    report = {
        "ok": True,
        "health": health,
        "textNorms": [round(n, 6) for n in norms],
        "simEnRu": round(sim_en_ru, 4),
        "simEnJa": round(sim_en_ja, 4),
        "simEnUnrelated": round(sim_en_unrelated, 4),
        "pngNorm": round(png_norm, 6),
        "svgNorm": round(svg_norm, 6),
        "clipTextNorm": round(clip_norm, 6),
        "pngDim": png_res["dim"],
        "svgPalette": svg_res["palette"],
        "securitySelfTest": {
            "deepSvgRejected": True,
            "negativeScaleSafe": True,
            "excessVerticesRejected": True,
            "oversizedRpcLineRejected": True,
        },
    }
    print(json.dumps(report, ensure_ascii=False))
    return 0


def read_bounded_rpc_line(stream: Any, max_bytes: int = MAX_RPC_LINE_BYTES) -> tuple[str | None, bool]:
    buf = getattr(stream, "buffer", None)
    if buf is not None:
        raw = buf.readline(max_bytes + 1)
        if not raw:
            return None, False
        if len(raw) > max_bytes:
            if not raw.endswith(b"\n"):
                while True:
                    drain = buf.readline(65536)
                    if not drain or drain.endswith(b"\n"):
                        break
            return None, True
        return raw.decode("utf-8", errors="replace"), False

    is_bytes_stream = isinstance(stream, (io.BytesIO, io.BufferedReader))
    raw_any = stream.readline(max_bytes + 1)
    if not raw_any:
        return None, False
    if is_bytes_stream:
        raw_b = raw_any if isinstance(raw_any, (bytes, bytearray)) else bytes(raw_any)
        if len(raw_b) > max_bytes:
            if not raw_b.endswith(b"\n"):
                while True:
                    drain = stream.readline(65536)
                    if not drain or drain.endswith(b"\n"):
                        break
            return None, True
        return bytes(raw_b).decode("utf-8", errors="replace"), False

    text_line = str(raw_any)
    if len(text_line.encode("utf-8")) > max_bytes:
        if not text_line.endswith("\n"):
            while True:
                drain = stream.readline(65536)
                if not drain or drain.endswith("\n"):
                    break
        return None, True
    return text_line, False


def _validate_texts_batch(params: dict[str, Any]) -> list[str]:
    texts = params.get("texts")
    if texts is None:
        texts = [str(params.get("text", ""))]
    if not isinstance(texts, list):
        raise ValueError("texts must be a list of strings")
    if len(texts) == 0 or len(texts) > MAX_RPC_BATCH_SIZE:
        raise ValueError(f"texts batch size must be 1..{MAX_RPC_BATCH_SIZE}")
    cleaned: list[str] = []
    for item in texts:
        if not isinstance(item, str):
            raise ValueError("All texts entries must be strings")
        cleaned.append(item)
    return cleaned


def run_stdio_worker() -> int:
    try:
        engine = NeuralEmbedderEngine()
        sys.stdout.write(json.dumps({"id": "__ready__", "ok": True, "result": engine.health_info()}, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except Exception as exc:
        sys.stdout.write(json.dumps({"id": "__ready__", "ok": False, "error": {"code": "INIT_ERROR", "message": str(exc)}}, ensure_ascii=False) + "\n")
        sys.stdout.flush()
        return 1

    while True:
        raw_line, oversized = read_bounded_rpc_line(sys.stdin, MAX_RPC_LINE_BYTES)
        if oversized:
            sys.stdout.write(
                json.dumps(
                    {
                        "id": None,
                        "ok": False,
                        "error": {
                            "code": "VALIDATION_ERROR",
                            "message": f"RPC line exceeds MAX_RPC_LINE_BYTES ({MAX_RPC_LINE_BYTES})",
                        },
                    },
                    ensure_ascii=False,
                )
                + "\n"
            )
            sys.stdout.flush()
            continue
        if raw_line is None:
            break

        line = raw_line.strip()
        if not line:
            continue
        req_id: Any = None
        try:
            req = json.loads(line)
            if not isinstance(req, dict):
                raise ValueError("RPC request must be a JSON object")
            req_id = req.get("id")
            method = req.get("method")
            params = req.get("params") or {}
            if not isinstance(params, dict):
                raise ValueError("RPC params must be a JSON object")

            if method == "shutdown":
                sys.stdout.write(json.dumps({"id": req_id, "ok": True, "result": {"shutdown": True}}) + "\n")
                sys.stdout.flush()
                return 0
            elif method == "health":
                res = engine.health_info()
            elif method == "embed_text":
                res = engine.embed_texts(_validate_texts_batch(params))
            elif method == "embed_image":
                b64 = params.get("imageBase64")
                if not isinstance(b64, str) or not b64:
                    raise ValueError("imageBase64 is required")
                if len(b64) > MAX_IMAGE_BASE64_BYTES:
                    raise ValueError(f"imageBase64 exceeds maximum payload length ({MAX_IMAGE_BASE64_BYTES})")
                try:
                    raw = base64.b64decode(b64, validate=True)
                except (ValueError, binascii.Error) as exc:
                    raise ValueError("Invalid base64 image payload") from exc
                if len(raw) == 0 or len(raw) > MAX_RASTER_BYTES:
                    raise ValueError(f"Decoded image byte length must be 1..{MAX_RASTER_BYTES}")
                res = engine.embed_image(raw, params.get("mimeType"))
            elif method == "embed_clip_text":
                res = engine.embed_clip_texts(_validate_texts_batch(params))
            else:
                raise ValueError(f"Unknown method: {method}")

            sys.stdout.write(json.dumps({"id": req_id, "ok": True, "result": res}, ensure_ascii=False) + "\n")
            sys.stdout.flush()
        except ValueError as exc:
            sys.stdout.write(json.dumps({"id": req_id, "ok": False, "error": {"code": "VALIDATION_ERROR", "message": str(exc)}}, ensure_ascii=False) + "\n")
            sys.stdout.flush()
        except Exception as exc:
            sys.stdout.write(json.dumps({"id": req_id, "ok": False, "error": {"code": "INFERENCE_ERROR", "message": str(exc)}}, ensure_ascii=False) + "\n")
            sys.stdout.flush()

    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="ForkPlay Neural Embedder Worker")
    parser.add_argument("--self-test", action="store_true", help="Run self-test and exit")
    args = parser.parse_args()
    if args.self_test:
        return run_self_test()
    return run_stdio_worker()


if __name__ == "__main__":
    raise SystemExit(main())
