# Engine view: the 3D page

"La salle des vannes", the 3D page validated by the owner on 2026-12-29 and deposited on 2026-12-30: the allocator in the centre, nine sectors in a circle, one conduit each. It is the starting point of #5228 and the reference for its look.

| File | Content |
| ---- | ------- |
| [index.html.txt](index.html.txt) | page, styles, buttons |
| [scene.js.txt](scene.js.txt) | the world: sectors, heat, snow, camera, decisions |
| [formes.js.txt](formes.js.txt) | the shapes: buildings, pipes, people |
| [desktop.png](desktop.png), [phone.png](phone.png) | first view at 1280 x 800 and 390 x 844, in Chromium with software rendering and a fallback font |

To open it: copy the three files elsewhere, remove `.txt` from their names, serve the folder over HTTP.

Read before use:

- The art direction belongs to the owner: do not change the drawing.
- Everything shown is sample data: sectors, analysts, amounts, decisions. None may reach the interface.
- The page loads three.js 0.147.0, its `OrbitControls` and the Barlow fonts from external servers, which the interface forbids (#5205): they must come from the service.
- `index.html` has inline styles and one inline script, which the Content-Security-Policy blocks: move them to files.
- The files end in `.txt` so that no tool runs or scans them as code of the product.
