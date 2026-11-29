# Cleans a third-party SVG for bundling: keeps only shape, mask, filter and gradient elements with
# whitelisted attributes, allows only local url(#id) references, prefixes ids, and with --mono
# draws every shape with currentColor. Simple class rules in a <style> block become attributes.
# Geometry is not changed.
# Usage: python3 -I sanitize.py <in.svg> <out.svg> <id-prefix> [--mono]
import re, sys
import xml.etree.ElementTree as ET

SVG = "http://www.w3.org/2000/svg"
ELEMENTS = {"svg", "g", "path", "circle", "ellipse", "rect", "polygon", "line", "defs", "mask", "clipPath", "filter",
            "feFlood", "feBlend", "feGaussianBlur", "feOffset", "feColorMatrix", "feComposite",
            "linearGradient", "radialGradient", "stop"}
ATTRS = {"d", "fill", "fill-rule", "clip-rule", "fill-opacity", "viewBox", "cx", "cy", "r", "rx", "ry", "x", "y",
         "width", "height", "id", "mask", "filter", "clip-path", "transform", "opacity", "stroke", "stroke-width",
         "stroke-linecap", "stroke-linejoin", "stroke-opacity", "stop-color", "stop-opacity", "offset",
         "gradientUnits", "gradientTransform", "x1", "y1", "x2", "y2", "fx", "fy", "maskUnits", "maskContentUnits",
         "filterUnits", "color-interpolation-filters", "flood-opacity", "flood-color", "result", "in", "in2",
         "mode", "stdDeviation", "dx", "dy", "values", "type", "operator", "points", "clipPathUnits", "mask-type"}
COLOR = re.compile(r"^(#[0-9a-fA-F]{3,8}|[a-zA-Z]+|rgba?\([\d.,\s%]+\)|[\d.]+)$")
LOCAL = re.compile(r"^url\(#([A-Za-z0-9_\-:.]+)\)$")

src, out, prefix = sys.argv[1], sys.argv[2], sys.argv[3]
mono = "--mono" in sys.argv
root = ET.parse(src).getroot()

CLASSES = {}
for style in root.iter(f"{{{SVG}}}style"):
    for selectors, body in re.findall(r"([^{}]+)\{([^}]*)\}", style.text or ""):
        for sel in selectors.split(","):
            sel = sel.strip()
            if re.fullmatch(r"\.[A-Za-z0-9_-]+", sel):
                CLASSES.setdefault(sel[1:], []).append(body)

def clean(el):
    tag = el.tag.split("}")[-1]
    if tag not in ELEMENTS:
        return None
    attrs = {}
    style = ";".join(b for c in el.get("class", "").split() for b in CLASSES.get(c, [])) + ";" + el.get("style", "")
    m = re.search(r"mask-type:\s*(alpha|luminance)", style)
    if m:
        attrs["mask-type"] = m.group(1)
    for prop, value in re.findall(r"(?<![\w-])(fill|stroke|fill-opacity|stroke-opacity|opacity|stop-color|stop-opacity|stroke-width|stroke-linecap|stroke-linejoin)\s*:\s*([^;]+)", style):
        value = value.strip()
        value = value.removesuffix("px")
        if COLOR.match(value):
            attrs[prop] = value
    for k, v in el.attrib.items():
        k = k.split("}")[-1]
        if k not in ATTRS:
            continue
        if "url(" in v:
            u = LOCAL.match(v.strip())
            if not u:
                continue
            v = f"url(#{prefix}-{u.group(1)})"
        if k == "id":
            v = f"{prefix}-{v}"
        if mono and k in ("fill", "stroke") and v not in ("none",):
            v = "currentColor"
        attrs[k] = v
    if tag == "svg":
        attrs = {k: v for k, v in attrs.items() if k not in ("width", "height", "x", "y")}
        vx, vy, vw, vh = (float(n) for n in attrs.get("viewBox", "0 0 24 24").replace(",", " ").split())
        side = max(vw, vh)
        fmt = lambda n: f"{n:g}"
        attrs["viewBox"] = " ".join(fmt(n) for n in (vx - (side - vw) / 2, vy - (side - vh) / 2, side, side))
        if mono:
            attrs["fill"] = "currentColor"
    node = ET.Element(tag, attrs)
    for child in el:
        c = clean(child)
        if c is not None:
            node.append(c)
    return node

ET.register_namespace("", SVG)
cleaned = clean(root)
cleaned.set("xmlns", SVG)
text = ET.tostring(cleaned, encoding="unicode").replace(f' xmlns:ns0="{SVG}"', "").replace("ns0:", "")
open(out, "w").write(text + "\n")
