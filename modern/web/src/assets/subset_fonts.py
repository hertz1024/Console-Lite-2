"""Build frontend font subsets from the shared repository fonts with python + fonttools[woff]."""
from pathlib import Path

from fontTools import subset


ASSETS = Path(__file__).resolve().parent
FONTS = ASSETS.parents[3] / "fonts"


def subset_font(source, destination, characters, family=None):
    options = subset.Options()
    options.flavor = "woff2"
    options.name_IDs = ["*"]
    font = subset.load_font(FONTS / source, options)
    if family:
        postscript_name = family.replace(" ", "") + "-Regular"
        names = {1: family, 3: postscript_name, 4: family, 6: postscript_name, 16: family}
        for record in font["name"].names[:]:
            if record.nameID in names:
                font["name"].setName(names[record.nameID], record.nameID, record.platformID, record.platEncID, record.langID)
        for top_dict in font["CFF "].cff.topDictIndex:
            top_dict.FamilyName = family
            top_dict.FullName = family
        font["CFF "].cff.fontNames = [postscript_name]
    reducer = subset.Subsetter(options=options)
    reducer.populate(text=characters)
    reducer.subset(font)
    subset.save_font(font, ASSETS / destination, options)


latin = "".join(chr(code) for code in range(32, 256)) + "…−"
interface = "".join(file.read_text(encoding="utf-8") for file in ASSETS.parent.glob("*.vue"))
cjk = "".join(sorted({character for character in interface if ord(character) > 255}))

subset_font("Roboto-Thin.ttf", "roboto-thin.woff2", latin)
subset_font("Roboto-Regular.ttf", "roboto-regular.woff2", latin)
subset_font("NotoSansCJKsc-Regular.otf", "noto-sans-sc-interface.woff2", cjk, "CL Interface SC")
