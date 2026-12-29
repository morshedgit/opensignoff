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

5. **Show the person** the screens that changed, before and after. Change it again until they say yes.
6. **Have it reviewed** by an agent that did not make it (`review-a-plugin`), with the pictures. It goes through every guideline below, one by one.
7. **Ask for approval** with `request_install` or `request_upgrade`. An Owner can go back to the app's own look in Settings, Appearance at any time, and `/?plain` at the end of the app's address opens it without any plugin's look.

## The guidelines

The app does not enforce these. It draws what the plugin says, on every screen. So they are strict for you: follow each one, and check each one when you review. Break one only when the person asked for it after you told them what it costs, and write that in the review.

**What a person decides about** (`approval`, `approvals`, `authorize`, the sign-in pages)

1. The question comes first, then what is new or risky, then what goes out, then the buttons. All of it is in the open: never folded, left out, covered, or below something else.
2. What is new or risky is at least as easy to see as the text around it: same size or larger, full contrast, never faded.
3. Every choice is there and looks like a choice. Reject is as easy to find as Approve.
4. Only the app's own words stand there. No headings, notes, marks or pictures of yours: "Checked" or a tick would read as the app's.
5. Every way to sign in stays visible, with its message when something went wrong.

**Every screen**

6. `rule` in `designSystem.screens` says how each piece should be shown. `top`: first and in the open. `show`: in the open. `reach`: somewhere, folded or not. `free`: yours to fold, draw another way or leave out.
7. A screen marked `plain` takes no headings of yours.
8. Errors, warnings and "are you sure" are never hidden, moved away from what they are about, or made to look like good news.
9. Green means good, amber means waiting, red means wrong or can't be undone. A word always says it too.
10. A component's own words describe what is there. They never state a result, a promise or the app's opinion.

**Easy to read and use**

11. Text reaches a contrast of 4.5:1 on what is behind it, in light and dark, buttons on hover included. Light mode is dark text on a light page, dark mode the reverse.
12. Text is at least 11 px, and what people read is 14 px or more. Use `rem`, `px` or a token: `em` inside `em` shrinks. No fonts that draw symbols.
13. Something to press is at least 34 px high, and focus can be seen.
14. Nothing covers something else, runs off the side at 390 px, or moves without being asked.

**Easy to keep**

15. Use tokens (`var(--os-*)`) for colours, fonts, corners and spacing, so the theme still works.
16. Style the kit's parts (`.kit-<name>`), the same everywhere. Aim at one place only when that place needs it. `!important` is for the rare rule that must outweigh what the app says about one place.
17. A bare element (`p`, `div`) in `kit.css` also changes what other plugins draw. Start each selector with one of the kit's classes.
18. Change the smallest thing that does it, and keep the parts' names.
