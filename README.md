# slscan-web

Browser app for a projector + webcam structured-light 3D scanner, compiled to
WebAssembly. This repository holds only the built app, served by GitHub Pages.

Open the Pages site in Chrome or Edge:
* with your hardware: webcam, an LCD monitor of known pixel pitch, a projector
  and a printed checkerboard
* without hardware: add `?sim=ideal` (or `?sim=realistic&scale=0.5&samples=2`)
  to the address to use a simulated camera, LCD and projector

The page walks through the calibration stages (camera from the LCD, square
size from the printout lying on the LCD, projector from the checkerboard)
and then scans, downloading each point cloud as a PLY file.

## The checkerboard to print

[checkerboard-a4.pdf](checkerboard-a4.pdf) or
[checkerboard-letter.pdf](checkerboard-letter.pdf): 10×7 squares of 25 mm,
the app's default. The app's *Download PDF* button makes the same file
(from the rig settings, if you change the board). Print at 100 % ("Actual
size", not "Fit to page") on matte paper. Use the loose printout for the
square-size step on the LCD, then glue it flat to something stiff for the
projector step.
