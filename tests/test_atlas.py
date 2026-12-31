"""Offline grid, crop and tiny-layer checks. Run with Python 3.10+ and Pillow."""

import importlib.util
import tempfile
import unittest
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]


def load_tool(name, filename):
    spec = importlib.util.spec_from_file_location(name, ROOT / "tools" / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


atlas = load_tool("atlas", "decompose/atlas.py")
baker = load_tool("baker", "bake-live2d-mesh.py")


class AtlasTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.folder = Path(directory.name)
        self.sheet = self.folder / "grid.png"
        self.files = [self.folder / f"{i}.png" for i in range(12)]

    def test_template_keeps_registration_in_every_cell(self):
        grid = atlas.template(ROOT / "assets/raw/pocketjs/pocketjs_master.jpg")
        self.assertEqual(grid.size, (1536, 1152))
        first = grid.crop((0, 0, 384, 384))
        for i in range(12):
            x, y = i % 4 * 384, i // 4 * 384
            self.assertEqual(grid.crop((x, y, x + 384, y + 384)), first)
            self.assertEqual(grid.getpixel((x, y + 33)), (0, 0, 0))
        grid.save(self.sheet)
        with self.assertRaisesRegex(ValueError, "square master"):
            atlas.template(self.sheet)

    def test_split_handles_scaled_grid_and_keeps_sparse_details_in_place(self):
        grid = Image.new("RGB", (4 * 362, 3 * 362), "black")
        for i in range(12):
            x, y = i % 4 * 362, i // 4 * 362
            grid.paste((0, 255, 0), (x + 1, y + 1, x + 361, y + 361))
            grid.putpixel((x + 28, y + 51), (80, 25, i))
        grid.save(self.sheet)
        atlas.split(self.sheet, self.files)
        for i, path in enumerate(self.files):
            with Image.open(path) as cell:
                self.assertEqual(cell.size, (358, 358))
                self.assertEqual(cell.getpixel((26, 49)), (80, 25, i))
                self.assertEqual(cell.getpixel((0, 0)), (0, 255, 0))

    def test_missing_divider_rejects_sheet_before_any_crops(self):
        grid = atlas.template(ROOT / "assets/raw/pocketjs/pocketjs_master.jpg")
        grid.paste((0, 255, 0), (0, 755, grid.width, 782))
        grid.save(self.sheet)
        with self.assertRaisesRegex(ValueError, "divider"):
            atlas.split(self.sheet, self.files)
        self.assertFalse(any(file.exists() for file in self.files))

    def test_loss_of_thin_brows_does_not_add_content_to_an_empty_layer(self):
        ink = (60, 47, 21)
        for chroma in ["#00ff00", "#ff00ff", "#00ffff"]:
            tile = Image.new("RGB", (120, 120), chroma)
            self.assertIsNone(baker.recover_thin_brows(tile, (360, 360), ink))
            ImageDraw.Draw(tile).line((20, 40, 42, 42), (85, 130, 30))
            recovered = baker.recover_thin_brows(tile, (360, 360), ink)
            self.assertTrue(baker.has_visible_pixels(recovered))
            self.assertEqual(recovered.getpixel((64, 121))[:3], ink)
            self.assertGreater(recovered.getpixel((64, 121))[3], 100)
            self.assertEqual(recovered.getpixel((0, 0))[3], 0)


if __name__ == "__main__":
    unittest.main()
