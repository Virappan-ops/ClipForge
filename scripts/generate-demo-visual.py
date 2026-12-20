"""Generate original ClipForge demo artwork; no external image inputs or libraries."""

import math
from pathlib import Path
import subprocess


def main():
    width, height = 2720, 1530
    pixels = bytearray()
    for y in range(height):
        t = min(1, y / 760)
        color = tuple(round(a + (b - a) * t) for a, b in zip((10, 17, 25), (91, 101, 60)))
        pixels.extend(bytes(color) * width)

    def polygon(points, color):
        points = [(x * 2, y * 2) for x, y in points]
        for y in range(max(0, math.floor(min(p[1] for p in points))), min(height, math.ceil(max(p[1] for p in points)) + 1)):
            crossings = []
            for a, b in zip(points, points[1:] + points[:1]):
                if (a[1] <= y < b[1]) or (b[1] <= y < a[1]):
                    crossings.append(a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1]))
            crossings.sort()
            for left, right in zip(crossings[::2], crossings[1::2]):
                left, right = max(0, math.ceil(left)), min(width, math.ceil(right))
                if right > left:
                    start = (y * width + left) * 3
                    pixels[start:start + (right - left) * 3] = bytes(color) * (right - left)

    def ellipse(x, y, rx, ry, color):
        polygon([(x + math.cos(i * math.tau / 80) * rx, y + math.sin(i * math.tau / 80) * ry) for i in range(80)], color)

    # Dusk, fictional canyon silhouettes and an unbranded geometric vehicle.
    ellipse(280, 226, 69, 69, (166, 183, 104))
    ellipse(292, 215, 66, 66, (38, 49, 42))
    polygon([(0, 348), (100, 310), (185, 330), (270, 285), (350, 320), (430, 290), (540, 330), (640, 325), (750, 360), (1360, 340), (1360, 765), (0, 765)], (48, 57, 48))
    polygon([(0, 235), (95, 260), (100, 300), (200, 306), (215, 350), (370, 363), (510, 407), (670, 412), (710, 765), (0, 765)], (47, 43, 37))
    polygon([(0, 300), (145, 330), (155, 365), (295, 380), (420, 445), (590, 470), (440, 765), (0, 765)], (31, 35, 33))
    polygon([(1360, 125), (1250, 150), (1240, 210), (1160, 226), (1150, 280), (1040, 290), (1030, 337), (880, 375), (780, 445), (1360, 765)], (73, 61, 44))
    polygon([(1360, 215), (1295, 236), (1285, 300), (1190, 315), (1170, 375), (1030, 400), (940, 465), (1360, 765)], (42, 43, 34))
    polygon([(1360, 355), (1250, 370), (1230, 420), (1115, 445), (1030, 535), (1360, 765)], (27, 33, 30))
    polygon([(0, 765), (440, 550), (625, 435), (694, 365), (723, 365), (810, 424), (1010, 520), (1360, 765)], (15, 22, 25))
    polygon([(0, 765), (440, 550), (625, 435), (694, 365), (697, 367), (634, 444), (453, 563), (40, 765)], (173, 210, 86))
    polygon([(1360, 754), (1008, 520), (809, 424), (723, 365), (720, 368), (804, 430), (996, 532), (1310, 765)], (188, 224, 94))
    for points in [[(449, 765), (482, 765), (599, 636), (582, 636)], [(627, 585), (638, 585), (676, 527), (668, 527)], [(687, 492), (693, 492), (705, 463), (701, 463)], [(706, 445), (710, 445), (713, 429), (710, 429)]]:
        polygon(points, (133, 152, 98))
    # Soft-looking stepped shadows and reflections are also generated geometry.
    ellipse(948, 671, 251, 39, (11, 17, 20))
    ellipse(804, 636, 36, 55, (7, 12, 16))
    ellipse(1117, 635, 34, 52, (7, 12, 16))
    ellipse(802, 638, 19, 32, (49, 61, 65))
    ellipse(1119, 638, 18, 31, (49, 61, 65))
    polygon([(749, 554), (825, 492), (1031, 484), (1143, 541), (1166, 625), (1106, 667), (786, 659), (738, 610)], (47, 64, 68))
    polygon([(827, 498), (876, 445), (1007, 448), (1081, 495)], (78, 99, 99))
    polygon([(847, 491), (884, 456), (1001, 459), (1053, 491)], (13, 29, 37))
    polygon([(749, 554), (827, 504), (1031, 499), (1143, 541), (1080, 564), (793, 565)], (74, 91, 91))
    polygon([(741, 579), (800, 592), (1097, 589), (1156, 566), (1166, 625), (1106, 667), (786, 659), (738, 610)], (25, 38, 44))
    polygon([(764, 570), (865, 579), (863, 589), (767, 580)], (202, 248, 101))
    polygon([(1023, 578), (1136, 554), (1138, 565), (1023, 588)], (202, 248, 101))
    polygon([(779, 637), (1101, 644), (1137, 619), (1140, 628), (1105, 655), (784, 647)], (118, 153, 94))
    polygon([(803, 605), (1094, 606), (1071, 628), (817, 625)], (10, 18, 23))
    polygon([(835, 544), (1034, 537), (1059, 541), (825, 553)], (98, 116, 111))

    destination = Path(__file__).resolve().parents[1] / "frontend/public/desert-run.webp"
    ppm = f"P6\n{width} {height}\n255\n".encode() + pixels
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "image2pipe", "-c:v", "ppm", "-i", "pipe:0",
                    "-vf", "scale=1360:765:flags=lanczos", "-frames:v", "1", "-c:v", "libwebp",
                    "-quality", "90", "-map_metadata", "-1", str(destination)], input=ppm, check=True, shell=False)


if __name__ == "__main__":
    main()
