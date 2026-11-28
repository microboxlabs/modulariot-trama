"""Writes the master tile (trama-icon.svg, depth 3) and ../../app-icon.svg: the tile
scaled into the 824x824 square at (100,100) of a 1024 canvas (macOS icon grid).
Run from this folder: python3 make_app_icon.py && (cd ../.. && pnpm tauri icon app-icon.svg)"""
import re
import gen3

tile = gen3.icon(gen3.layout(45, crown=(256, 256)), 3, 'phi', 'hh', style='tinta')
open('trama-icon.svg', 'w').write(tile)
inner = re.fullmatch(r'<svg[^>]*>(.*)</svg>', tile, re.S).group(1)
open('../../app-icon.svg', 'w').write(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">'
    f'<g transform="translate(100 100) scale({824 / 512})">{inner}</g></svg>\n')
