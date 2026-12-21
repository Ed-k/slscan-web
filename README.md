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
