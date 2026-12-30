"""Prepare and cut the fixed 4×3 Live2D sheet. Only Pillow is required."""

import argparse
import sys
from pathlib import Path

try:
    from PIL import Image
except ImportError:
    sys.exit("Install Pillow in your Python environment or set PYTHON to the baker's interpreter.")


COLS, ROWS = 4, 3
TILE = 384


def check_master(image):
    if image.width != image.height:
        raise ValueError("Atlas mode needs a square master. Normalize it first.")


def template(master):
    with Image.open(master) as image:
        check_master(image)
        tile = image.convert("RGB").resize((TILE - 2, TILE - 2), Image.Resampling.LANCZOS)
    grid = Image.new("RGB", (COLS * TILE, ROWS * TILE), "black")
    for row in range(ROWS):
        for col in range(COLS):
            grid.paste(tile, (col * TILE + 1, row * TILE + 1))
    return grid


def intervals(image, count):
    """Locate black dividers near equal intervals. Reject a missing or shifted grid."""
    length, height = image.size
    pitch = length / count
    margin = max(2, round(pitch / 192))
    starts = [margin]
    ends = []
    for index in range(1, count):
        center = round(index * pitch)
        lines = []
        for x in range(center - 2 * margin, center + 2 * margin):
            histogram = image.crop((x, 0, x + 1, height)).histogram()
            if sum(histogram[:80]) >= height * 0.8:
                lines.append(x)
        if not lines or lines[-1] - lines[0] >= 2 * margin:
            raise ValueError(f"Expected a thin black divider near {center}px. Check the 4×3 grid.")
        ends.append(min(center - margin, lines[0] - 1))
        starts.append(max(center + margin, lines[-1] + 2))
    return list(zip(starts, ends + [length - margin]))


def split(sheet, files):
    with Image.open(sheet) as source:
        width, height = source.size
        if min(width / COLS, height / ROWS) < 32 or abs(width / COLS - height / ROWS) > max(2, width / COLS * 0.01):
            raise ValueError(f"Expected a 4:3 sheet with square cells, got {width}×{height}.")
        rgb = source.convert("RGB")
    gray = rgb.convert("L")
    columns = intervals(gray, COLS)
    rows = intervals(gray.transpose(Image.Transpose.TRANSPOSE), ROWS)
    boxes = [(x0, y0, x1, y1) for y0, y1 in rows for x0, x1 in columns]
    # Validate the entire grid before creating any files. Preserve the full
    # tile margins so sparse eyebrows and accessories stay in master space.
    for file in files:
        if file.exists():
            raise ValueError(f"Refusing to overwrite {file}.")
    for file, box in zip(files, boxes):
        with file.open("xb") as output:
            rgb.crop(box).save(output, "PNG")
    print(f"Cut {len(boxes)} layers from {width}×{height}.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    prepare = commands.add_parser("template", help="Write a 4×3 template PNG to stdout")
    prepare.add_argument("master", type=Path)
    crop = commands.add_parser("split", help="Cut a sheet into 12 files in row-major order")
    crop.add_argument("sheet", type=Path)
    crop.add_argument("master", type=Path)
    crop.add_argument("files", type=Path, nargs=COLS * ROWS)
    args = parser.parse_args()
    if args.command == "template":
        template(args.master).save(sys.stdout.buffer, "PNG")
    else:
        with Image.open(args.master) as image:
            check_master(image)
        split(args.sheet, args.files)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError) as exc:
        sys.exit(f"Atlas error: {exc}")
