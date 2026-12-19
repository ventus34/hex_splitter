# HexSplitter

**Plan a hexagonal photo wall, slice your artwork into tiles, and generate 3D-printable frames.**

HexSplitter runs in your browser. It handles image processing locally and requires no account or backend.

![HexSplitter planner with an alpine lake photo sliced across a custom grid, a PNG group, and a selected half hex](screenshots/wall-planner.webp)

## Quick start

Use Node.js 22 or later and a modern browser.

```sh
git clone https://github.com/ventus34/hex_splitter.git
cd hex_splitter
npm ci
npm start
```

Open **http://127.0.0.1:8080**. Set a different port with `PORT=8081 npm start`.

## From photo to wall

The workspace pairs a collapsible **Image Library** on the left with a contextual **Inspector** on the right (**Design**, **Panels**, **Frames**, and **Export** tabs). Project actions live under the **Project** menu in the header, alongside undo/redo, **EN/PL** language switching, and a quick **Export** button that shows a warning dot when any part exceeds the print bed.

1. **Build your layout.** In the **Design** inspector tab, set the tile size, gap, and flat-top or pointy-top orientation under **Grid Configuration**. Under **New grid**, enter rows and columns and click **Create grid**. Select a tile to add neighbors, remove it, or open **Shape** to make a half hex, cut it from multiple sides, or split it into two parts.
2. **Add your artwork.** Drop photos into the **Image Library**. Choose **Single** (one image across the whole wall), **Per hex** (individual tiles), or **Span** (one image stretched across a selection). Switch to **Photo** mode or click a tile with artwork to reveal the full image with on-canvas zoom and rotation handles.
3. **Check the fit.** Open **Wall Preview** to see the artwork with optional frames, gaps, tile labels, and a ruler. Open **Export → Print check** for production dimensions, image resolution, missing artwork, and print-bed results for tiles, frames, and PNG panels.
4. **Export and assemble.** Download the artwork and any frame files from the **Export** tab, then use the **Assembly Guide** to match each piece to its tile code and position.

### On-canvas photo editor

Reveal the full photo behind your grid to adjust crops directly on the board. Drag the photo or **Move** to pan, drag any **corner handle** to zoom, and drag the top **rotation knob** to rotate (hold **Shift** to snap to 15° steps). Use the floating toolbar for exact values or step adjustments.

![On-canvas photo editor revealing the full alpine lake image with corner zoom handles, rotation knob, and floating controls](screenshots/photo-editor.webp)

### Wall preview

![Wall Preview showing the alpine lake layout with frames, a light background, and a scale ruler](screenshots/wall-preview.webp)

### Assembly guide

The guide includes a color-coded wall map matching unique frame IDs, overall dimensions (with and without frames), and a tile list with artwork and frame thumbnails. Use **Print instructions (PDF)** to print the guide or save it as a PDF.

![Assembly Guide with overall dimensions, a color-coded wall map, and tile and frame thumbnails](screenshots/assembly-guide.webp)

Choose **Mounting template 1:1** for full-size outlines on A4 or A3. Each sheet includes alignment marks, the positions of the parts and a 100 mm ruler. Print at 100% with browser headers and footers off. Measure the ruler before aligning the sheets along their 10 mm overlaps. You can print a range of sheets at a time.

## Editing and fitting the wall

- Use **Select multiple** to tap tiles or drag a selection box. Shift extends the selection. Ctrl or Cmd toggles individual tiles. On the keyboard, use the arrows to move and Space to toggle tiles in multi-select mode. Escape clears the selection.
- Click **Actions** (or open **Edit selection** in the **Design** tab) to lock tiles, apply the current shape draft, copy or remove tiles, or assign a photo. Copying gives complete shared crops, seams and PNG groups their own copies. A partial selection keeps its individual crops and omits the incomplete groups and seams. Locked tiles retain their position, shape and crop. Unlock them before changing the geometry of the whole wall or editing a shared photo that affects them. When adding a tile would extend the wall beyond its photo, the planner refits the unlocked tiles.
- Choose a photo and **Assign by clicking** to assign it without dragging. In **Single** mode this selects the wall photo. In the other modes you can tap tiles or auto-fill them in row order, using the order in the image library. Use **Skip tile artwork** to mark a tile that should still appear in the assembly guide and frame export. In **Single** mode, select omitted tiles and use **Restore artwork** to put the wall photo back.
- Drag the photo or its **Move** control to adjust the crop of the selected tile, its group, or the whole wall, depending on the assignment mode. With **Move** focused, use the arrow keys to nudge the photo. Drag a **corner handle** to zoom or the top **rotation knob** to rotate (hold **Shift** to snap to 15° increments); rotation and zoom apply to every use of the same image. **Crop guides** snap a drag to the center or an edge. Hold Alt to pause snapping, or turn the guides off.
- **Fit to the wall** finds a tile size for the current layout or suggests new layouts for a target tile count. It accounts for the wall margins, frame outlines and active print-bed checks. Half tiles scale with the layout while custom cuts, splits and corner seams keep their recorded millimeter measurements.

## Export options

| Output | What you get |
| --- | --- |
| **Tile artwork** | One PNG or JPEG per assigned tile in a ZIP. PNG preserves transparency. Choose a DPI or retain the source resolution. |
| **HueForge panels** | One transparent PNG per group in a ZIP. Each filename includes the physical width and height in millimeters. |
| **Printable frames (beta)** | STL files in a ZIP for hollow outlines, backing plates, or sleeves with a lip. Configure the clearance, width, and thickness in millimeters. |
| **Unique frames** | One STL per identical geometry, with quantities and tile codes in `print-list.csv`. The identifiers match the colored assembly map. |
| **Frames in 3MF** | Frame geometries and their instances in millimeters. The instances retain their assembly positions. Arrange them on print plates in your slicer. [3MF Core Specification](https://github.com/3MFConsortium/spec_core/blob/master/3MF%20Core%20Specification.md) |

To create a **HueForge panel**, switch to **PNG groups** in the planner (which opens the **Panels** inspector tab), select two or more connected tiles, and click **Save group**. Assign artwork to every tile in the group, then click **Download PNG groups (.ZIP)** in the **Export** tab. The **Panel gap** changes the spacing in the exported panel and preserves each tile's shape and crop. Use the dimensions in the filename to size the panel in HueForge.

Use **Group panels for the print bed** to preview connected groups that fit at 0° or 90° after accounting for the bed margin and raster limits. Edit a proposal with tile codes or keep individual tiles separate. The planner leaves tiles with omitted artwork out of new groups and preserves existing groups by default.

The **Image quality** overlay compares the lower effective source PPI of the two axes with the requested export DPI. Green meets the target. Yellow indicates enlargement by up to 2× and pink indicates more than 2×. Gray marks tiles without a photo. In Original mode a PNG panel uses the highest source density among its members, and the overlay flags members that need enlargement to match it.

## 3D frame setup

In the **Frames** inspector tab, open **3D preview and accessories** to inspect a selected frame from above or below. The preview and STL and 3MF exports use the same triangles. The sample ZIP contains five corner sockets with clearances from 0.1 to 0.5 mm and one matching reference insert. Try the insert in the sockets. One dot marks each tenth of a millimeter. Select the clearance that fits and apply it to the project.

![3D frame preview modal showing the underside of a sleeve frame with magnet recess, mounting hole, LED cable hole, and engraved tile code](screenshots/frame-workshop.webp)

Backing plates and sleeves support magnet recesses, through holes for fasteners and LED cables, and underside tile codes. Hole placement is automatic. A diameter of zero omits the hole. The print report points out floors or contours that are too small for the selected features. Each engraved code makes its frame distinct for export.

**Bridges and spacers** exports bridges to glue to compatible solid-backed frames and a spacer sized to the tile gap. The mounting CSV gives bridge locations in millimeters from the upper-left corner of the assembly and lists the adjacent parts that could not accept a bridge.

## Save and reuse your work

| Option | What it keeps |
| --- | --- |
| **Browser autosave** | Your current project and image library on this browser and site. Clearing site data removes the autosave. |
| **Save Project** (`.hexproj`) | A portable backup with the layout, crops, settings, and original images. |
| **Save preset** (`.hexpreset`) | The layout, tile shapes, PNG groups, and settings. Loading a preset keeps your current image library. |

Use the arrow keys to select a tile, **Enter** to open its photo controls, **Tab** to reach them, and **Delete** in Grid mode to open removal confirmation. On touchscreens, tap to select a tile or drag from an empty area of the board to pan. Use **Ctrl/Cmd+Z** and **Ctrl/Cmd+Shift+Z** to undo or redo up to 100 states in the current editing session. Loading a full project, resetting the project, or adding or removing library images starts a new undo history. One browser tab can edit the project at a time.

<details>
<summary>Project and export limits</summary>

- A layout can span up to 25 rows and 25 columns, with a maximum of 625 tiles.
- A `.hexproj` archive can be up to 250 MiB, with up to 300 MiB of unpacked data and a 50 MiB limit per source image. The app validates an imported project before replacing the current one.
- ZIP exports support progress and cancellation. Browsers with a file picker can stream archives to disk up to the ZIP32 limit of just under 4 GiB. The buffered download fallback supports archives up to 256 MiB. Project backups keep their own 250 MiB limit.
- Raster exports have a pixel limit per output image and a total pixel limit across source images. Lowering the DPI reduces output size. Exporting fewer tiles or using smaller source images can reduce the total source size.

</details>

## Static hosting

Serve `index.html`, `css/`, `js/`, and `vendor/` together over HTTP or HTTPS. A static deployment runs without Node.js. JSZip is bundled, and the optional Inter font is loaded from Google Fonts with a system fallback. The local [static server](server/static-server.js) shows which files it serves and the security headers it applies.

## Tests

Run the full suite after installing dependencies.

```sh
npx playwright install chromium
npm test
```

Use `CHROME_CHANNEL=chrome npm test` to run with an installed copy of Google Chrome. Use `npm run test:unit` or `npm run test:browser` to run one suite. See the [test guide](tests/README.md) for coverage details.

---

<sub>Originally developed in collaboration with Antigravity (Google DeepMind).</sub>
