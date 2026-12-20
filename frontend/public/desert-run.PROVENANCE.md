# Demo artwork provenance

`desert-run.webp` is original procedural ClipForge project artwork: a fictional
dusk canyon, road and unbranded geometric vehicle in graphite/lime colors.
It is not gameplay footage, a photograph, or an adaptation of the replaced image.

- Source: `scripts/generate-demo-visual.py` in this repository.
- Inputs: authored coordinates, colors and mathematical shapes only; no external
  images, models, logos, fonts, textures or generative-AI service were used.
- Generation: Python standard library produces a supersampled PPM; existing FFmpeg
  scales it to 1360 × 765 (16:9) and encodes WebP without metadata.
- Reproduce from the repository root: `python scripts/generate-demo-visual.py`.
- License: the repository's MIT license applies to this original artwork and generator.

This replaces the previous asset in the current tree only. Git history is unchanged.
