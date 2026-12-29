# Playbook: change the design

For how the app looks and where things sit, on every screen, sign-in and approvals included. All of it is a plugin's files, so nothing here needs a change to the core. The person says what they want; you change the files and show them pictures.

1. **Read** `get_playbook` with `principles`, then `get_contract`: `designSystem.screens` has every screen and its pieces, and `designSystem.kit` the parts in use. See the parts in Settings, Appearance, Components.
2. **Pick the smallest change that does it.**

   | They want | Change |
   | --- | --- |
   | Other colours, fonts, sizes, roundness | `theme` in `manifest.json` |
   | Things in another order, side by side, folded or left out | `layout.screens` in `manifest.json` |
   | The menu's areas or the cards on Home in another order | `layout.sections`, `layout.home` |
   | A card, button or status to look different everywhere | That part in `kit.css`, with `"kit": "app"` |
   | A part that is not there yet, such as a timeline | A new part in `kit.css` and `parts.json`, used with `as` |
   | New information, or something new to do | Not design: `build-a-plugin`, or `change-the-core` when a core screen lacks it |

3. **Start from what is in use.** If the workspace has its own look plugin, change that one (`get_plugin`). If not, make one plugin that holds the theme, the layout and the kit. Never edit the catalog's `design-kit`: a copy stops getting its updates. A kit holds only the parts it changes; the rest stay.
4. **Run the test copy** and look at every picture (`build-a-plugin` step 3). For a theme, a layout or a kit it shows the app's own screens with made-up people, an email waiting for approval and the sign-in page, on a computer, a phone and in dark. Each save takes new pictures.

   ```
   node scripts/sandbox.ts <the look plugin's folder> --shots shots
   ```

5. **Show the person** the screens that changed, before and after. Change it again until they say yes. If the app refuses a layout, the message says which piece must be there and why: move that piece, don't look for a way around it.
6. **Have it reviewed** by an agent that did not make it (`review-a-plugin`), with the pictures. For a design it also asks: can you still tell what to do first on each screen? Is anything that matters quieter than before?
7. **Ask for approval** with `request_install` or `request_upgrade`. An Owner can go back to the app's own look in Settings, Appearance at any time.
