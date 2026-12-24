"""Build frontend font subsets from the shared repository fonts with python + fonttools[woff].

Usage:
  python modern/web/src/assets/subset_fonts.py
  python modern/web/src/assets/subset_fonts.py --material-only
  python modern/web/src/assets/subset_fonts.py --extra-icon check_circle
  python modern/web/src/assets/subset_fonts.py --list-icons

Requires:
  python -m pip install "fonttools[woff]"
  (provides both fontTools and brotli for WOFF2 read/write).
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path


ASSETS = Path(__file__).resolve().parent
WEB_SRC = ASSETS.parent
FONTS = ASSETS.parents[3] / "fonts"

ICON_NAME_RE = re.compile(r"^[a-z][a-z0-9_]*$")
ICON_ELEMENT_RE = re.compile(
    r"""<([a-zA-Z][\w:-]*)\b[^>]*\bclass\s*=\s*["'][^"']*\bmaterial-icons\b[^"']*["'][^>]*>([\s\S]*?)</\1\s*>"""
)
MUSTACHE_RE = re.compile(r"\{\{([\s\S]*?)\}\}")
QUOTED_ICON_RE = re.compile(r"""['"]([a-z][a-z0-9_]*)['"]""")
ICON_PROP_RE = re.compile(r"""\bicon\s*:\s*['"]([a-z][a-z0-9_]*)['"]""")
ICON_FN_RE = re.compile(r"""\bfunction\s+\w*[iI]con\w*\s*\([^)]*\)[^{]*\{""")
RETURN_STMT_RE = re.compile(r"""\breturn\s+([^;\n]+)""")
COMPARISON_LITERAL_RE = re.compile(
    r"""(?:===|!==|==|!=)\s*['"][^'"]*['"]|['"][^'"]*['"]\s*(?:===|!==|==|!=)"""
)


def _iter_icon_helper_bodies(text: str) -> list[str]:
    bodies: list[str] = []
    for match in ICON_FN_RE.finditer(text):
        start = match.end() - 1
        depth = 0
        for index in range(start, len(text)):
            ch = text[index]
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    bodies.append(text[start : index + 1])
                    break
    return bodies


def scan_material_icons(src_dir: Path) -> tuple[set[str], set[str], set[str]]:
    """Scan web/src/**/*.{vue,ts} for Material Icons ligature names.

    Returns (explicit_icons, helper_icons, all_string_literals):
      - explicit_icons: static text and quoted literals inside `.material-icons` elements
        plus `icon: '...'` object property literals.
      - helper_icons: quoted snake_case literals inside `*icon*()` helper functions.
      - all_string_literals: all quoted lowercase snake_case literals across `.vue`/`.ts`
        files, used as a safety net by intersecting with GSUB `liga` entries in the source font.
    """
    explicit_icons: set[str] = set()
    helper_icons: set[str] = set()
    all_literals: set[str] = set()

    files = sorted(
        path
        for ext in ("*.vue", "*.ts")
        for path in src_dir.rglob(ext)
    )
    for path in files:
        text = path.read_text(encoding="utf-8")
        for literal in QUOTED_ICON_RE.findall(text):
            all_literals.add(literal)
        for prop_icon in ICON_PROP_RE.findall(text):
            explicit_icons.add(prop_icon)
        for body in _iter_icon_helper_bodies(text):
            for ret_expr in RETURN_STMT_RE.findall(body):
                cleaned_ret = COMPARISON_LITERAL_RE.sub("", ret_expr)
                for literal in QUOTED_ICON_RE.findall(cleaned_ret):
                    helper_icons.add(literal)
        for element_match in ICON_ELEMENT_RE.finditer(text):
            inner = element_match.group(2)
            for expr in MUSTACHE_RE.findall(inner):
                cleaned_expr = COMPARISON_LITERAL_RE.sub("", expr)
                for literal in QUOTED_ICON_RE.findall(cleaned_expr):
                    explicit_icons.add(literal)
            static_text = MUSTACHE_RE.sub("", inner).strip()
            if static_text and "<" not in static_text and ICON_NAME_RE.match(static_text):
                explicit_icons.add(static_text)
    return explicit_icons, helper_icons, all_literals


def extract_ligature_map(font) -> dict[str, str]:
    """Extract ASCII ligature string -> target glyph name from GSUB `liga` tables."""
    if "GSUB" not in font:
        return {}
    gsub = font["GSUB"].table
    if not gsub.FeatureList or not gsub.LookupList:
        return {}

    glyph_to_char: dict[str, str] = {}
    for code, glyph_name in sorted((font.getBestCmap() or {}).items()):
        if glyph_name not in glyph_to_char or (code < 128 and ord(glyph_to_char[glyph_name]) >= 128):
            glyph_to_char[glyph_name] = chr(code)

    lookup_indices: list[int] = []
    for record in gsub.FeatureList.FeatureRecord:
        if record.FeatureTag == "liga":
            for index in record.Feature.LookupListIndex:
                if index not in lookup_indices:
                    lookup_indices.append(index)

    ligature_map: dict[str, str] = {}
    for lookup_index in lookup_indices:
        lookup = gsub.LookupList.Lookup[lookup_index]
        for subtable in lookup.SubTable:
            target_subtable = subtable
            lookup_type = lookup.LookupType
            if lookup_type == 7:
                if getattr(subtable, "ExtensionLookupType", None) != 4:
                    continue
                target_subtable = subtable.ExtSubTable
                lookup_type = 4
            if lookup_type != 4 or not hasattr(target_subtable, "ligatures"):
                continue
            for first_glyph, ligatures in target_subtable.ligatures.items():
                first_char = glyph_to_char.get(first_glyph)
                if first_char is None:
                    continue
                for lig in ligatures:
                    rest = [glyph_to_char.get(component) for component in lig.Component]
                    if any(ch is None for ch in rest):
                        continue
                    name = first_char + "".join(rest)
                    ligature_map.setdefault(name, lig.LigGlyph)
    return ligature_map


def _load_subset_module():
    try:
        from fontTools import subset
        import brotli  # noqa: F401
    except ImportError as exc:
        raise SystemExit(
            "Missing WOFF2 font subsetting dependencies (fontTools + brotli).\n"
            'Install them inside a dedicated environment or run: python -m pip install "fonttools[woff]"\n'
            f"Original error: {exc}"
        ) from exc
    return subset


def subset_font(subset, source: str, destination: str, characters: str, family: str | None = None) -> None:
    options = subset.Options()
    options.flavor = "woff2"
    options.name_IDs = ["*"]
    font = subset.load_font(FONTS / source, options)
    if family:
        postscript_name = family.replace(" ", "") + "-Regular"
        names = {1: family, 3: postscript_name, 4: family, 6: postscript_name, 16: family}
        for record in font["name"].names[:]:
            if record.nameID in names:
                font["name"].setName(
                    names[record.nameID],
                    record.nameID,
                    record.platformID,
                    record.platEncID,
                    record.langID,
                )
        for top_dict in font["CFF "].cff.topDictIndex:
            top_dict.FamilyName = family
            top_dict.FullName = family
        font["CFF "].cff.fontNames = [postscript_name]
    reducer = subset.Subsetter(options=options)
    reducer.populate(text=characters)
    reducer.subset(font)
    subset.save_font(font, ASSETS / destination, options)


def subset_material_icons(
    subset,
    source: str = "material.woff2",
    destination: str = "material.woff2",
    extra_icons: list[str] | tuple[str, ...] = (),
) -> tuple[list[str], int, int]:
    """Subset Material Icons WOFF2 while keeping GSUB `liga` and input `cmap` intact."""
    font_path = FONTS / source
    options = subset.Options()
    options.flavor = "woff2"
    options.name_IDs = ["*"]
    options.layout_features = ["*"]
    # Disable layout closure so fontTools does not pull back every icon composed from ASCII letters.
    options.layout_closure = False
    options.recommended_glyphs = True

    font = subset.load_font(font_path, options)
    ligature_map = extract_ligature_map(font)
    if not ligature_map:
        raise RuntimeError(f"No GSUB liga mappings found in {font_path}")

    explicit_icons, helper_icons, all_literals = scan_material_icons(WEB_SRC)
    known_names = set(ligature_map)
    missing_explicit = sorted(explicit_icons - known_names)
    if missing_explicit:
        raise ValueError(f"Missing Material Icons ligatures in {source}: {', '.join(missing_explicit)}")

    missing_helper = sorted(helper_icons - known_names)
    if missing_helper:
        raise ValueError(f"Missing Material Icons helper ligatures in {source}: {', '.join(missing_helper)}")

    extra_set = {name.strip() for name in extra_icons if name.strip()}
    missing_extra = sorted(extra_set - known_names)
    if missing_extra:
        raise ValueError(f"Missing --extra-icon ligatures in {source}: {', '.join(missing_extra)}")

    # Intersect all snake_case literals with known GSUB ligatures so dynamic bindings never drop an icon.
    used_icons = explicit_icons | helper_icons | (all_literals & known_names) | extra_set
    if not used_icons:
        raise RuntimeError(f"No Material Icons ligatures detected under {WEB_SRC}")

    chars = "".join(sorted({ch for name in used_icons for ch in name}))
    keep_glyphs = sorted({ligature_map[name] for name in used_icons})
    best_cmap = font.getBestCmap() or {}
    if 0x20 in best_cmap:
        keep_glyphs.append(best_cmap[0x20])

    reducer = subset.Subsetter(options=options)
    reducer.populate(text=chars, glyphs=keep_glyphs)
    reducer.subset(font)

    recheck_map = extract_ligature_map(font)
    lost_ligatures = sorted(used_icons - set(recheck_map))
    if lost_ligatures:
        raise RuntimeError(f"Subset lost GSUB liga entries: {', '.join(lost_ligatures)}")
    recheck_cmap = font.getBestCmap() or {}
    lost_chars = "".join(sorted(ch for ch in chars if ord(ch) not in recheck_cmap))
    if lost_chars:
        raise RuntimeError(f"Subset lost cmap characters: {lost_chars}")

    target_path = ASSETS / destination
    temp_path = target_path.with_suffix(target_path.suffix + ".tmp")
    before_size = font_path.stat().st_size
    try:
        subset.save_font(font, temp_path, options)
        font.close()
        verify_font = subset.load_font(temp_path, options)
        try:
            verify_map = extract_ligature_map(verify_font)
            lost_on_save = sorted(used_icons - set(verify_map))
            if lost_on_save:
                raise RuntimeError(f"Saved WOFF2 lost GSUB liga entries: {', '.join(lost_on_save)}")
        finally:
            verify_font.close()
        temp_path.replace(target_path)
    finally:
        font.close()
        if temp_path.exists():
            temp_path.unlink()
    after_size = target_path.stat().st_size
    return sorted(used_icons), before_size, after_size


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build frontend WOFF2 font subsets.")
    parser.add_argument("--list-icons", action="store_true", help="Print scanned Material Icons names without requiring fontTools.")
    parser.add_argument("--material-only", action="store_true", help="Subset only material.woff2.")
    parser.add_argument("--extra-icon", action="append", default=[], help="Additional Material Icons ligature name to retain.")
    args = parser.parse_args(argv)

    if args.list_icons:
        explicit_icons, helper_icons, _ = scan_material_icons(WEB_SRC)
        detected = sorted(explicit_icons | helper_icons | {name.strip() for name in args.extra_icon if name.strip()})
        for name in detected:
            print(name)
        print(f"Total explicit/helper icons: {len(detected)}", file=sys.stderr)
        return 0

    subset = _load_subset_module()
    if not args.material_only:
        latin = "".join(chr(code) for code in range(32, 256)) + "…−"
        interface = "".join(file.read_text(encoding="utf-8") for file in WEB_SRC.glob("*.vue"))
        cjk = "".join(sorted({character for character in interface if ord(character) > 255}))
        subset_font(subset, "Roboto-Thin.ttf", "roboto-thin.woff2", latin)
        subset_font(subset, "Roboto-Regular.ttf", "roboto-regular.woff2", latin)
        subset_font(subset, "NotoSansCJKsc-Regular.otf", "noto-sans-sc-interface.woff2", cjk, "CL Interface SC")

    used_icons, before_size, after_size = subset_material_icons(subset, extra_icons=args.extra_icon)
    print(f"material.woff2: {before_size} -> {after_size} bytes ({len(used_icons)} icons retained)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
