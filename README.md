# slscan-web

Browser app for a projector + webcam structured-light 3D scanner, compiled to
WebAssembly. This repository holds only the built app, served by GitHub Pages.

Open the Pages site in Chrome or Edge:
* with your hardware: webcam, an LCD monitor of known pixel pitch, a projector
  and a printed checkerboard
* without hardware: add `?sim=ideal` (or `?sim=realistic&scale=0.5&samples=2`)
  to the address to use a simulated camera, LCD and projector

The page walks through the calibration stages (camera from the LCD, square
size entered or measured on the LCD, projector from the checkerboard)
and then scans. Each scan opens in a 3D viewer (rotate, pan, zoom, measure
distances) and downloads as a PLY point cloud or mesh; the viewer also opens
PLY files from disk. *Maps* shows each scan's intermediate results per
camera pixel (decoded projector column and row, depth, epipolar error, why
pixels are missing, and the captured pattern frames), with a readout of the
values under the pointer, for tracking down decoding and calibration
problems.

## The checkerboard to print

[checkerboard-a4.pdf](checkerboard-a4.pdf) or
[checkerboard-letter.pdf](checkerboard-letter.pdf): 10×7 squares of 25 mm,
the app's default. The app's *Download PDF* button makes the same file
(from the rig settings, if you change the board). Print at 100 % ("Actual
size", not "Fit to page") on matte paper. Glue it flat to something stiff for
the projector step. Its square size sets the scan scale: enter the printed
size (usually within 0.5 %), or better, a steel-ruler measurement across 8
squares; measuring it on the LCD (optional, with the loose printout) is the
most accurate.
