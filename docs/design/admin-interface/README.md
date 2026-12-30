# Admin interface mockups

Screens drawn by the owner in Google Stitch, exported on 2026-12-30: the reference for the look of `admin-interface` ([ADR-0100](../../adr/0100-admin-interface-for-the-owner.md), #5204).
Colours, type and spacing: [design-system.md](design-system.md).

| Page | Desktop (1280 px) | Phone (390 px) |
| ---- | ----------------- | -------------- |
| Home | [image](home-desktop.png), [HTML](home-desktop.html.txt) | [image](home-phone.png), [HTML](home-phone.html.txt) |
| Problem | [image](problem-desktop.png), [HTML](problem-desktop.html.txt) | [image](problem-phone.png), [HTML](problem-phone.html.txt) |
| Tasks | [image](tasks-desktop.png), [HTML](tasks-desktop.html.txt) | not drawn |
| Portfolio | [image](portfolio-desktop.png), [HTML](portfolio-desktop.html.txt) | [image](portfolio-phone.png), [HTML](portfolio-phone.html.txt) |
| Infrastructure | [image](infrastructure-desktop.png), [HTML](infrastructure-desktop.html.txt) | not drawn |
| Risk | [image](risk-desktop.png), [HTML](risk-desktop.html.txt) | [image](risk-phone.png), [HTML](risk-phone.html.txt) |
| Journal | [image](journal-desktop.png), [HTML](journal-desktop.html.txt) | not drawn |

Read before use:

- Every figure, time, alert and issue number is sample data: none may reach the interface.
- The HTML is a visual reference, not code to ship: it loads Tailwind, fonts and icons from
  external servers, which the interface forbids (#5205). It is stored as `.html.txt` so that no
  tool runs or scans it as a page of the product.
- The menu badges differ from one screen to another (2 or 7 tasks): the real count is one number.
- The engine view of the Infrastructure page is replaced by the 3D page: [engine-view/](engine-view/README.md) (#5228).
