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

Image.MAX_IMAGE_PIXELS = 64_000_000

MAX_SVG_BYTES = 6 * 1024 * 1024
MAX_RASTER_BYTES = 12 * 1024 * 1024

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
        if len(h) == 3:
            r, g, b = int(h[0] * 2, 16), int(h[1] * 2, 16), int(h[2] * 2, 16)
            return (r, g, b, max(0, min(255, int(255 * opacity))))
        if len(h) == 6:
            r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
            return (r, g, b, max(0, min(255, int(255 * opacity))))
        if len(h) == 8:
            r, g, b, a = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), int(h[6:8], 16)
            return (r, g, b, max(0, min(255, int(a * opacity))))
    m_rgb = re.match(
        r"rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([0-9.]+))?\s*\)",
        low,
    )
    if m_rgb:
        r = max(0, min(255, int(m_rgb.group(1))))
        g = max(0, min(255, int(m_rgb.group(2))))
        b = max(0, min(255, int(m_rgb.group(3))))
        a_f = float(m_rgb.group(4)) if m_rgb.group(4) is not None else 1.0
        return (r, g, b, max(0, min(255, int(255 * a_f * opacity))))
    return None


def _parse_transform(transform_str: str | None) -> tuple[float, float, float, float]:
    tx, ty, sx, sy = 0.0, 0.0, 1.0, 1.0
    if not transform_str:
        return tx, ty, sx, sy
    for m in re.finditer(r"translate\(\s*([^)]+)\)", transform_str):
        nums = [float(x) for x in re.findall(r"[-+]?(?:\d*\.\d+|\d+)", m.group(1))]
        if len(nums) >= 1:
            tx += nums[0]
        if len(nums) >= 2:
            ty += nums[1]
    for m in re.finditer(r"scale\(\s*([^)]+)\)", transform_str):
        nums = [float(x) for x in re.findall(r"[-+]?(?:\d*\.\d+|\d+)", m.group(1))]
        if len(nums) == 1:
            sx *= nums[0]
            sy *= nums[0]
        elif len(nums) >= 2:
            sx *= nums[0]
            sy *= nums[1]
    return tx, ty, sx, sy


def _parse_points(points_str: str | None) -> list[tuple[float, float]]:
    if not points_str:
        return []
    nums = [float(x) for x in re.findall(r"[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?", points_str)]
    pts: list[tuple[float, float]] = []
    for i in range(0, len(nums) - 1, 2):
        pts.append((nums[i], nums[i + 1]))
    return pts


def _parse_svg_path(d: str) -> list[list[tuple[float, float]]]:
    tokens = re.findall(r"[A-Za-z]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?", d)
    subpaths: list[list[tuple[float, float]]] = []
    current: list[tuple[float, float]] = []
    cx, cy = 0.0, 0.0
    sx, sy = 0.0, 0.0
    cmd = ""
    i = 0

    def next_num() -> float:
        nonlocal i
        val = float(tokens[i])
        i += 1
        return val

    while i < len(tokens):
        tok = tokens[i]
        if tok.isalpha():
            cmd = tok
            i += 1
            if cmd in ("Z", "z"):
                if current:
                    current.append((sx, sy))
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
                current = [(cx, cy)]
                sx, sy = cx, cy
                cmd = "L"
            elif cmd == "m":
                cx += next_num()
                cy += next_num()
                if current:
                    subpaths.append(current)
                current = [(cx, cy)]
                sx, sy = cx, cy
                cmd = "l"
            elif cmd == "L":
                cx, cy = next_num(), next_num()
                current.append((cx, cy))
            elif cmd == "l":
                cx += next_num()
                cy += next_num()
                current.append((cx, cy))
            elif cmd == "H":
                cx = next_num()
                current.append((cx, cy))
            elif cmd == "h":
                cx += next_num()
                current.append((cx, cy))
            elif cmd == "V":
                cy = next_num()
                current.append((cx, cy))
            elif cmd == "v":
                cy += next_num()
                current.append((cx, cy))
            elif cmd == "C":
                _ = next_num(), next_num(), next_num(), next_num()
                cx, cy = next_num(), next_num()
                current.append((cx, cy))
            elif cmd == "c":
                _ = next_num(), next_num(), next_num(), next_num()
                cx += next_num()
                cy += next_num()
                current.append((cx, cy))
            elif cmd in ("S", "Q"):
                _ = next_num(), next_num()
                cx, cy = next_num(), next_num()
                current.append((cx, cy))
            elif cmd in ("s", "q"):
                _ = next_num(), next_num()
                cx += next_num()
                cy += next_num()
                current.append((cx, cy))
            elif cmd == "T":
                cx, cy = next_num(), next_num()
                current.append((cx, cy))
            elif cmd == "t":
                cx += next_num()
                cy += next_num()
                current.append((cx, cy))
            elif cmd == "A":
                _ = next_num(), next_num(), next_num(), next_num(), next_num()
                cx, cy = next_num(), next_num()
                current.append((cx, cy))
            elif cmd == "a":
                _ = next_num(), next_num(), next_num(), next_num(), next_num()
                cx += next_num()
                cy += next_num()
                current.append((cx, cy))
            else:
                i += 1
        except IndexError:
            break

    if current:
        subpaths.append(current)
    return subpaths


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

    forbidden_tags = {"script", "foreignobject", "iframe", "object", "embed"}
    for elem in root.iter():
        local_tag = elem.tag.split("}")[-1].lower()
        if local_tag in forbidden_tags:
            raise ValueError(f"Unsafe SVG element rejected: {local_tag}")
        for attr_name, attr_val in elem.attrib.items():
            local_attr = attr_name.split("}")[-1].lower()
            if local_attr.startswith("on") or "javascript:" in attr_val.lower():
                raise ValueError(f"Unsafe SVG attribute rejected: {local_attr}")

    vb_raw = root.attrib.get("viewBox")
    if vb_raw:
        vb_nums = [float(x) for x in re.findall(r"[-+]?(?:\d*\.\d+|\d+)", vb_raw)]
        if len(vb_nums) >= 4 and vb_nums[2] > 0 and vb_nums[3] > 0:
            vb_x, vb_y, vb_w, vb_h = vb_nums[0], vb_nums[1], vb_nums[2], vb_nums[3]
        else:
            vb_x, vb_y, vb_w, vb_h = 0.0, 0.0, 100.0, 100.0
    else:
        vb_x, vb_y = 0.0, 0.0
        vb_w = max(1.0, _parse_float(root.attrib.get("width"), 100.0))
        vb_h = max(1.0, _parse_float(root.attrib.get("height"), 100.0))

    scale = min(canvas_size / vb_w, canvas_size / vb_h)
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
    ) -> None:
        tag = _strip_ns(elem.tag).lower()
        if tag in ("defs", "lineargradient", "radialgradient", "clippath", "mask", "title", "desc"):
            return

        style = _parse_style(elem.attrib.get("style"))
        local_tx, local_ty, local_sx, local_sy = _parse_transform(elem.attrib.get("transform"))
        ntx = tx + local_tx * sx
        nty = ty + local_ty * sy
        nsx = sx * local_sx
        nsy = sy * local_sy

        opacity = parent_opacity * _parse_float(elem.attrib.get("opacity") or style.get("opacity"), 1.0)
        fill_attr = elem.attrib.get("fill") or style.get("fill") or parent_fill
        stroke_attr = elem.attrib.get("stroke") or style.get("stroke") or parent_stroke
        fill_op = _parse_float(elem.attrib.get("fill-opacity") or style.get("fill-opacity"), 1.0)
        stroke_op = _parse_float(elem.attrib.get("stroke-opacity") or style.get("stroke-opacity"), 1.0)
        sw = max(1, int(round(_parse_float(elem.attrib.get("stroke-width") or style.get("stroke-width"), 1.0) * scale * min(nsx, nsy))))

        fill_col = _parse_color(fill_attr, gradients, opacity * fill_op)
        stroke_col = _parse_color(stroke_attr, gradients, opacity * stroke_op)

        if tag == "rect":
            x = _parse_float(elem.attrib.get("x"), 0.0)
            y = _parse_float(elem.attrib.get("y"), 0.0)
            w = _parse_float(elem.attrib.get("width"), 0.0)
            h = _parse_float(elem.attrib.get("height"), 0.0)
            if w > 0 and h > 0:
                p0 = to_px(x, y, ntx, nty, nsx, nsy)
                p1 = to_px(x + w, y + h, ntx, nty, nsx, nsy)
                rx = _parse_float(elem.attrib.get("rx") or elem.attrib.get("ry"), 0.0) * scale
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
                p0 = to_px(cx - r, cy - r, ntx, nty, nsx, nsy)
                p1 = to_px(cx + r, cy + r, ntx, nty, nsx, nsy)
                draw.ellipse([p0[0], p0[1], p1[0], p1[1]], fill=fill_col, outline=stroke_col, width=sw if stroke_col else 0)
        elif tag == "ellipse":
            cx = _parse_float(elem.attrib.get("cx"), 0.0)
            cy = _parse_float(elem.attrib.get("cy"), 0.0)
            rx = _parse_float(elem.attrib.get("rx"), 0.0)
            ry = _parse_float(elem.attrib.get("ry"), 0.0)
            if rx > 0 and ry > 0:
                p0 = to_px(cx - rx, cy - ry, ntx, nty, nsx, nsy)
                p1 = to_px(cx + rx, cy + ry, ntx, nty, nsx, nsy)
                draw.ellipse([p0[0], p0[1], p1[0], p1[1]], fill=fill_col, outline=stroke_col, width=sw if stroke_col else 0)
        elif tag == "line":
            x1 = _parse_float(elem.attrib.get("x1"), 0.0)
            y1 = _parse_float(elem.attrib.get("y1"), 0.0)
            x2 = _parse_float(elem.attrib.get("x2"), 0.0)
            y2 = _parse_float(elem.attrib.get("y2"), 0.0)
            if stroke_col:
                p0 = to_px(x1, y1, ntx, nty, nsx, nsy)
                p1 = to_px(x2, y2, ntx, nty, nsx, nsy)
                draw.line([p0, p1], fill=stroke_col, width=sw)
        elif tag == "polygon":
            pts = [to_px(px, py, ntx, nty, nsx, nsy) for px, py in _parse_points(elem.attrib.get("points"))]
            if len(pts) >= 3:
                draw.polygon(pts, fill=fill_col, outline=stroke_col, width=sw if stroke_col else 0)
        elif tag == "polyline":
            pts = [to_px(px, py, ntx, nty, nsx, nsy) for px, py in _parse_points(elem.attrib.get("points"))]
            if len(pts) >= 2 and stroke_col:
                draw.line(pts, fill=stroke_col, width=sw)
        elif tag == "path":
            d = elem.attrib.get("d", "")
            for sub in _parse_svg_path(d):
                pts = [to_px(px, py, ntx, nty, nsx, nsy) for px, py in sub]
                if len(pts) >= 3 and fill_col:
                    draw.polygon(pts, fill=fill_col, outline=stroke_col, width=sw if stroke_col else 0)
                elif len(pts) >= 2 and stroke_col:
                    draw.line(pts, fill=stroke_col, width=sw)

        for child in elem:
            render_elem(child, fill_attr, stroke_attr, opacity, ntx, nty, nsx, nsy)

    for child in root:
        render_elem(child, root.attrib.get("fill", "#000000"), root.attrib.get("stroke"), 1.0, 0.0, 0.0, 1.0, 1.0)

    return img.convert("RGB")


def decode_image_bytes(raw_bytes: bytes, mime_type: str | None = None) -> Image.Image:
    if len(raw_bytes) == 0 or len(raw_bytes) > MAX_RASTER_BYTES:
        raise ValueError(f"Image byte length must be 1..{MAX_RASTER_BYTES}")

    head = raw_bytes[:512].decode("utf-8", errors="ignore").lower()
    is_svg = (mime_type and "svg" in mime_type.lower()) or ("<svg" in head)
    if is_svg:
        return rasterize_svg_bytes(raw_bytes)

    try:
        with Image.open(io.BytesIO(raw_bytes)) as opened:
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
    }
    print(json.dumps(report, ensure_ascii=False))
    return 0


def run_stdio_worker() -> int:
    try:
        engine = NeuralEmbedderEngine()
        sys.stdout.write(json.dumps({"id": "__ready__", "ok": True, "result": engine.health_info()}, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except Exception as exc:
        sys.stdout.write(json.dumps({"id": "__ready__", "ok": False, "error": {"code": "INIT_ERROR", "message": str(exc)}}, ensure_ascii=False) + "\n")
        sys.stdout.flush()
        return 1

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id: Any = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            method = req.get("method")
            params = req.get("params") or {}

            if method == "shutdown":
                sys.stdout.write(json.dumps({"id": req_id, "ok": True, "result": {"shutdown": True}}) + "\n")
                sys.stdout.flush()
                return 0
            elif method == "health":
                res = engine.health_info()
            elif method == "embed_text":
                texts = params.get("texts")
                if texts is None:
                    texts = [str(params.get("text", ""))]
                res = engine.embed_texts(list(texts))
            elif method == "embed_image":
                b64 = params.get("imageBase64")
                if not b64:
                    raise ValueError("imageBase64 is required")
                raw = base64.b64decode(b64)
                res = engine.embed_image(raw, params.get("mimeType"))
            elif method == "embed_clip_text":
                texts = params.get("texts")
                if texts is None:
                    texts = [str(params.get("text", ""))]
                res = engine.embed_clip_texts(list(texts))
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
