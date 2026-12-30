# Engine view: the 3D page

"La salle des vannes", the 3D page validated by the owner on 2026-12-29 and deposited on 2026-12-30: the allocator in the centre, nine sectors in a circle, one conduit each. It is the starting point of #5228 and the reference for its look.

| File | Content |
| ---- | ------- |
| [index.html.txt](index.html.txt) | page, styles, buttons |
| [scene.js.txt](scene.js.txt) | the world: sectors, heat, snow, camera, decisions |
| [formes.js.txt](formes.js.txt) | the shapes: buildings, pipes, people |
| [exemple.js.txt](exemple.js.txt) | the state the page reads (`window.ETAT`: mode, time, amounts, sectors, analysts, opinion, confidence) and its sample set; `lireEtat` in `scene.js` replaces a missing or invalid field by a neutral value and flags the state incomplete |
| [desktop.png](desktop.png), [phone.png](phone.png) | first view at 1280 x 800 and 390 x 844, in Chromium with software rendering and a fallback font |

Two more pages, also validated on 2026-12-29, show one sector up close. The main page does not have these behaviours: take them from here.

| Folder | What it shows | Issues |
| ------ | ------------- | ------ |
| [sector-states/](sector-states/) | normal, late data (blizzard), service down (red beacon), training replay, training live | #5232, #5239, #5240 |
| [sector-sizes/](sector-sizes/) | 1, 6 and 300 analysts; above 12, piled-up districts of 25 houses at most | #5230 |

Each folder holds its page, its two scripts and one capture per case. Its `formes.js` is an older version than the one of the main page: for the shapes both have, the main page wins.

Trial controls, not part of the interface: "Prendre une décision", the heat buttons ("Éteint" to "Brûlant"), the choice of state and the choice of size. They go away with #5231. In the interface, state, size and heat come from the engine.

To open a page: copy its three files elsewhere, remove `.txt` from their names, serve the folder over HTTP.

Read before use:

- The art direction belongs to the owner: do not change the drawing.
- Everything shown comes from `exemple.js` (sample data). None may reach the interface: the engine supplies `window.ETAT` instead. The random opinions and decisions of the trial controls remain until #5231.
- The pages load three.js 0.147.0, its `OrbitControls` and the Barlow fonts from external servers, which the interface forbids (#5205): they must come from the service.
- Each `index.html` has inline styles and one inline script, which the Content-Security-Policy blocks: move them to files.
- The files end in `.txt` so that no tool runs or scans them as code of the product.
