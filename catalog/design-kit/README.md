# Design kit

Ready-made parts for the app's screens and for what plugins draw, so everything looks like the same app. `kit.css` says how each looks, the active theme colours them, and `parts.json` has an example of each, shown in Settings, Appearance, Components. A plugin writes plain HTML with these class names and lists `design-kit` in its manifest's `uses`; the app puts them on its own screens itself.

| Part | Class | For |
| --- | --- | --- |
| Card frame | `kit-box` | Around a card. The app draws it: a plugin's card is what goes inside |
| Button, input | `kit-button` (`primary`, `danger`), `kit-input` | The app's own; in a View, a link can look like a button |
| Table | `kit-table` | Rows and columns |
| Tabs of a screen | `kit-tabbar`, `kit-tab` (`active`) | The app's own |
| Page | `kit-page` | The whole of a View |
| Above | `kit-above`, `kit-head` | What stands above an email or a page shown as people get it |
| Tabs | `kit-tabs`, `kit-other`, `kit-main` | Email or plain text, without a script |
| Title, quiet text, code | `kit-title` (`big`, `small`), `kit-quiet`, `kit-code`, `kit-link` | Words |
| Status | `kit-status` (`good`, `wait`, `bad`) | A word on a soft tint |
| Note | `kit-note` (`good`, `wait`, `bad`) | One thing the person should know |
| Facts | `kit-facts` on a `dl` | A name and its value |
| Numbers | `kit-numbers` on a `dl`, `kit-number` for one | A few figures side by side |
| List, steps | `kit-list`, `kit-steps` | Lines of the same thing; what to do in order |
| More | `kit-more` on a `details`, `kit-in` inside it | Details for your developer |
| Text | `kit-text` on a `pre` | Plain text or code |
| Empty | `kit-empty` | Nothing here yet, and what to do first |
| Card | `kit-card`, `kit-glance`, `kit-glance-top`, `kit-glance-title`, `kit-glance-text` | One item in a list |

```html
<div class="kit-card">
  <p class="kit-title small">Spring menu</p>
  <p><span class="kit-status wait">Waiting for approval</span></p>
  <dl class="kit-facts"><dt>To</dt><dd>Regulars, 42 people</dd></dl>
</div>
```

## A kit of your own
Copy this folder under another name, so this one keeps its updates, and keep the class names. It may hold only the parts it changes: the rest stay as they are here.

On the app's own screens only a part's look counts: the theme's colours, borders, corners, shadows, padding, type. A line that would hide, move or cover something is left out there.

## Rules for a new part
- An example in `parts.json`.
- Only tokens (`var(--os-*)`) for colours, fonts and corners.
- It must read well in light and dark, at 390 pixels wide, and with a very long name.
- Add one only when two plugins need it. Until then the plugin draws its own.

## Permissions
None. It has no actions and stores no data.

## What it sends or publishes
Nothing.

## Settings
Settings, Appearance chooses the kit in use. Without one, the app keeps this look and plugins show the same words, unstyled.
