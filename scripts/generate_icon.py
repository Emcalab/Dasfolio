"""Generate original Dasfolio macOS Studio icon (.icns) + crisp menu bar & browser favicons.

Design motif (100% distinct from Apple Photos):
- Deep obsidian-slate macOS studio squircle tile
- Stacked colorful archive folio / DAS bay cards peeking cleanly at the top
- Precision beveled 6-segment prismatic camera lens ring with sapphire glass core,
  dual studio specular highlights, and a subtle emerald DAS-connected LED dot
"""

from __future__ import annotations

import math
import sys
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter


def _make_squircle_mask(size: int, pad: int, radius: int) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    d = ImageDraw.Draw(mask)
    d.rounded_rectangle([pad, pad, size - pad, size - pad], radius=radius, fill=255)
    return mask


def _lerp_color(c1: tuple[int, int, int], c2: tuple[int, int, int], t: float) -> tuple[int, int, int]:
    t = max(0.0, min(1.0, t))
    return (
        int(c1[0] + (c2[0] - c1[0]) * t),
        int(c1[1] + (c2[1] - c1[1]) * t),
        int(c1[2] + (c2[2] - c1[2]) * t),
    )


def _draw_linear_gradient_rect(
    size: int,
    box: tuple[float, float, float, float],
    radius: int,
    top_color: tuple[int, int, int],
    bottom_color: tuple[int, int, int],
    alpha: int = 255,
    horizontal: bool = False,
) -> Image.Image:
    layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    mask = Image.new("L", (size, size), 0)
    md = ImageDraw.Draw(mask)
    md.rounded_rectangle(box, radius=radius, fill=alpha)

    grad = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    gd = ImageDraw.Draw(grad)
    x0, y0, x1, y1 = [int(v) for v in box]
    if horizontal:
        span = max(1, x1 - x0)
        for x in range(x0, x1 + 1):
            c = _lerp_color(top_color, bottom_color, (x - x0) / span)
            gd.line([(x, y0), (x, y1)], fill=(*c, 255))
    else:
        span = max(1, y1 - y0)
        for y in range(y0, y1 + 1):
            c = _lerp_color(top_color, bottom_color, (y - y0) / span)
            gd.line([(x0, y), (x1, y)], fill=(*c, 255))

    layer.paste(grad, (0, 0), mask)
    return layer


def _draw_prism_ring(
    size: int,
    cx: float,
    cy: float,
    outer_r: float,
    inner_r: float,
    gap_deg: float = 7.0,
) -> Image.Image:
    """Draw a sleek 6-segment prismatic optical aperture ring (distinct hexagonal/shutter aesthetic)."""
    # 6 distinct studio prism colors arranged smoothly around the lens barrel
    segments: list[tuple[int, int, int]] = [
        (56, 189, 248),   # Sky Cyan
        (59, 130, 246),   # Electric Cobalt
        (168, 85, 247),   # Vivid Violet
        (244, 63, 94),    # Studio Coral Rose
        (251, 146, 60),   # Warm Amber
        (52, 211, 153),   # Emerald Mint
    ]

    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(canvas)
    step = 360.0 / len(segments)
    start_offset = -120.0

    for i, col in enumerate(segments):
        a0 = start_offset + i * step + gap_deg / 2.0
        a1 = start_offset + (i + 1) * step - gap_deg / 2.0
        draw.pieslice(
            [cx - outer_r, cy - outer_r, cx + outer_r, cy + outer_r],
            start=a0,
            end=a1,
            fill=(*col, 255),
        )

    # Punch crisp inner circle to form the precision segmented ring
    ring_mask = Image.new("L", (size, size), 255)
    rmd = ImageDraw.Draw(ring_mask)
    rmd.ellipse([cx - inner_r, cy - inner_r, cx + inner_r, cy + inner_r], fill=0)

    alpha = ImageChops.multiply(canvas.getchannel("A"), ring_mask)
    canvas.putalpha(alpha)

    # Soft specular sheen across top-left of ring
    sheen = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    sd = ImageDraw.Draw(sheen)
    sd.pieslice(
        [cx - outer_r, cy - outer_r, cx + outer_r, cy + outer_r],
        start=205,
        end=325,
        fill=(255, 255, 255, 42),
    )
    sheen_alpha = ImageChops.multiply(sheen.getchannel("A"), canvas.getchannel("A"))
    sheen.putalpha(sheen_alpha)
    canvas = Image.alpha_composite(canvas, sheen)
    return canvas


def draw_app_icon(target_size: int) -> Image.Image:
    """Original Dasfolio Studio icon: dark glass squircle + stacked colorful folio layers + prismatic lens."""
    size = max(1024, target_size * 2)
    im = Image.new("RGBA", (size, size), (0, 0, 0, 0))

    pad = int(size * 0.085)
    radius = int(size * 0.225)
    tile_mask = _make_squircle_mask(size, pad, radius)

    # 1. Deep Obsidian-Indigo Studio Glass Background
    bg = _draw_linear_gradient_rect(
        size=size,
        box=(pad, pad, size - pad, size - pad),
        radius=radius,
        top_color=(30, 35, 50),
        bottom_color=(14, 16, 24),
    )
    im = Image.alpha_composite(im, bg)

    # Subtle ambient top-center cyan/violet studio glow
    glow = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse(
        [size * 0.16, size * 0.06, size * 0.84, size * 0.62],
        fill=(56, 139, 253, 38),
    )
    glow = glow.filter(ImageFilter.GaussianBlur(radius=size * 0.09))
    im = Image.alpha_composite(im, glow)

    # 2. Stacked Archive Folio / DAS Bay Cards peeking cleanly behind main chassis
    # Back-most layer (vivid amber-coral strip)
    card_back = _draw_linear_gradient_rect(
        size=size,
        box=(size * 0.26, size * 0.17, size * 0.74, size * 0.34),
        radius=int(size * 0.055),
        top_color=(251, 146, 60),
        bottom_color=(244, 63, 94),
        horizontal=True,
    )
    im = Image.alpha_composite(im, card_back)

    # Middle layer (electric cyan-cobalt-violet folio sheet)
    card_mid = _draw_linear_gradient_rect(
        size=size,
        box=(size * 0.205, size * 0.23, size * 0.795, size * 0.44),
        radius=int(size * 0.065),
        top_color=(56, 189, 248),
        bottom_color=(129, 140, 248),
        horizontal=True,
    )
    im = Image.alpha_composite(im, card_mid)

    # Soft drop shadow behind front studio chassis
    shadow = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    shd = ImageDraw.Draw(shadow)
    shd.rounded_rectangle(
        [size * 0.15, size * 0.31, size * 0.85, size * 0.84],
        radius=int(size * 0.115),
        fill=(0, 0, 0, 145),
    )
    shadow = shadow.filter(ImageFilter.GaussianBlur(radius=size * 0.025))
    im = Image.alpha_composite(im, shadow)

    # 3. Front Frosted Dark-Titanium Camera / DAS Vault Chassis
    chassis = _draw_linear_gradient_rect(
        size=size,
        box=(size * 0.155, size * 0.295, size * 0.845, size * 0.825),
        radius=int(size * 0.11),
        top_color=(44, 49, 64),
        bottom_color=(22, 25, 35),
    )
    im = Image.alpha_composite(im, chassis)

    # Crisp metallic top highlight on front chassis
    chassis_rim = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    crd = ImageDraw.Draw(chassis_rim)
    crd.rounded_rectangle(
        [size * 0.155, size * 0.295, size * 0.845, size * 0.825],
        radius=int(size * 0.11),
        outline=(255, 255, 255, 42),
        width=max(2, int(size * 0.005)),
    )
    im = Image.alpha_composite(im, chassis_rim)

    # Subtle Emerald DAS-Connected Status LED Dot (top-right of chassis)
    led_cx = size * 0.755
    led_cy = size * 0.382
    led_glow = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    lgd = ImageDraw.Draw(led_glow)
    lg_r = size * 0.038
    lgd.ellipse([led_cx - lg_r, led_cy - lg_r, led_cx + lg_r, led_cy + lg_r], fill=(52, 211, 153, 140))
    led_glow = led_glow.filter(ImageFilter.GaussianBlur(radius=size * 0.015))
    im = Image.alpha_composite(im, led_glow)

    led_dot = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ldd = ImageDraw.Draw(led_dot)
    l_r = size * 0.022
    ldd.ellipse([led_cx - l_r, led_cy - l_r, led_cx + l_r, led_cy + l_r], fill=(52, 211, 153, 255))
    ldd.ellipse(
        [led_cx - l_r * 0.45, led_cy - l_r * 0.45, led_cx + l_r * 0.15, led_cy + l_r * 0.15],
        fill=(220, 255, 240, 220),
    )
    im = Image.alpha_composite(im, led_dot)

    # 4. Precision Prismatic Optical Lens Centerpiece
    cx = size * 0.50
    cy = size * 0.562

    # Recessed dark barrel housing
    barrel = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    bd = ImageDraw.Draw(barrel)
    r_barrel = size * 0.215
    bd.ellipse([cx - r_barrel, cy - r_barrel, cx + r_barrel, cy + r_barrel], fill=(12, 14, 21, 255))
    im = Image.alpha_composite(im, barrel)

    # 6-segment prismatic aperture ring
    prism_ring = _draw_prism_ring(
        size=size,
        cx=cx,
        cy=cy,
        outer_r=size * 0.194,
        inner_r=size * 0.126,
        gap_deg=7.5,
    )
    im = Image.alpha_composite(im, prism_ring)

    # Deep sapphire optical glass core
    lens_core = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    lcd = ImageDraw.Draw(lens_core)
    r_core = size * 0.118
    lcd.ellipse([cx - r_core, cy - r_core, cx + r_core, cy + r_core], fill=(15, 23, 42, 255))
    r_inner = size * 0.095
    lcd.ellipse([cx - r_inner, cy - r_inner, cx + r_inner, cy + r_inner], fill=(24, 42, 82, 255))
    r_pupil = size * 0.060
    lcd.ellipse([cx - r_pupil, cy - r_pupil, cx + r_pupil, cy + r_pupil], fill=(10, 14, 28, 255))

    # Realistic optical lens coating reflections
    # Primary cyan-white upper-left catchlight
    h1_x, h1_y, h1_r = cx - size * 0.042, cy - size * 0.042, size * 0.030
    lcd.ellipse([h1_x - h1_r, h1_y - h1_r, h1_x + h1_r, h1_y + h1_r], fill=(224, 242, 254, 225))
    # Secondary violet-rose lower-right internal reflection
    h2_x, h2_y, h2_r = cx + size * 0.038, cy + size * 0.036, size * 0.014
    lcd.ellipse([h2_x - h2_r, h2_y - h2_r, h2_x + h2_r, h2_y + h2_r], fill=(244, 114, 182, 165))
    im = Image.alpha_composite(im, lens_core)

    # 5. Outer macOS squircle bevel rim
    outer_rim = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ordraw = ImageDraw.Draw(outer_rim)
    ordraw.rounded_rectangle(
        [pad, pad, size - pad, size - pad],
        radius=radius,
        outline=(255, 255, 255, 36),
        width=max(2, size // 128),
    )
    im = Image.alpha_composite(im, outer_rim)

    final = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    final.paste(im, (0, 0), tile_mask)
    return final.resize((target_size, target_size), Image.Resampling.LANCZOS)


def draw_compact_icon(target_size: int) -> Image.Image:
    """Full-bleed crisp prismatic 6-segment lens ring + sapphire pupil for 16px/32px browser tab & menu bar."""
    size = max(256, target_size * 8)
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    cx = cy = size / 2.0

    # Subtle dark lens backing circle so prism colors pop sharply on both light & dark macOS menu bars/tabs
    backing = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    bd = ImageDraw.Draw(backing)
    r_bg = size * 0.47
    bd.ellipse([cx - r_bg, cy - r_bg, cx + r_bg, cy + r_bg], fill=(18, 22, 34, 245))
    canvas = Image.alpha_composite(canvas, backing)

    # Bold 6-segment prismatic ring
    ring = _draw_prism_ring(
        size=size,
        cx=cx,
        cy=cy,
        outer_r=size * 0.43,
        inner_r=size * 0.23,
        gap_deg=10.0,
    )
    canvas = Image.alpha_composite(canvas, ring)

    # Crisp sapphire optical center + bright catchlight
    core = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    cd = ImageDraw.Draw(core)
    r_c = size * 0.165
    cd.ellipse([cx - r_c, cy - r_c, cx + r_c, cy + r_c], fill=(30, 58, 138, 255))
    r_p = size * 0.095
    cd.ellipse([cx - r_p, cy - r_p, cx + r_p, cy + r_p], fill=(12, 18, 36, 255))
    hx, hy, hr = cx - size * 0.065, cy - size * 0.065, size * 0.058
    cd.ellipse([hx - hr, hy - hr, hx + hr, hy + hr], fill=(224, 242, 254, 240))
    canvas = Image.alpha_composite(canvas, core)

    return canvas.resize((target_size, target_size), Image.Resampling.LANCZOS)


def main() -> None:
    out_icns = Path(sys.argv[1]).resolve()
    out_icns.parent.mkdir(parents=True, exist_ok=True)
    base = draw_app_icon(1024)
    append_imgs = [draw_app_icon(sz) for sz in (512, 256, 128, 64, 32, 16)]
    base.save(out_icns, format="ICNS", append_images=append_imgs)
    print(f"Generated {out_icns}")

    # Menu bar @2x crisp icon (36x36 px = 18x18 pt Retina)
    menubar_png = out_icns.parent / "MenuBarIcon.png"
    draw_compact_icon(36).save(menubar_png, format="PNG")
    print(f"Generated {menubar_png}")

    if len(sys.argv) >= 3:
        out_png = Path(sys.argv[2]).resolve()
        pub_dir = out_png.parent
        pub_dir.mkdir(parents=True, exist_ok=True)
        draw_app_icon(256).save(out_png, format="PNG")
        draw_app_icon(180).save(pub_dir / "apple-touch-icon.png", format="PNG")
        draw_compact_icon(32).save(pub_dir / "favicon-32x32.png", format="PNG")
        draw_compact_icon(64).save(
            pub_dir / "favicon.ico",
            format="ICO",
            sizes=[(16, 16), (32, 32), (48, 48), (64, 64)],
        )
        print(f"Generated crisp web favicons in {pub_dir}")


if __name__ == "__main__":
    main()
