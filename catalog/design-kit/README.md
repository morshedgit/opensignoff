# Design kit

Ready-made parts for what plugins draw, so every plugin looks like the same app. It is one stylesheet, `kit.css`. The app gives it to every plugin's cards and Views, and the active theme colours it. A plugin writes plain HTML with these class names and lists `design-kit` in its manifest's `uses`.

| Part | Class | For |
| --- | --- | --- |
| Page | `kit-page` | The whole of a View |
| Above | `kit-above`, `kit-head` | What stands above an email or a page shown as people get it |
| Tabs | `kit-tabs`, `kit-other`, `kit-main` | Email or plain text, without a script |
| Title, quiet text, code | `kit-title` (`small`), `kit-quiet`, `kit-code`, `kit-link` | Words |
| Status | `kit-status` (`good`, `wait`, `bad`) | A dot and a word |
| Note | `kit-note` (`good`, `wait`, `bad`) | One thing the person should know |
| Facts | `kit-facts` on a `dl` | A name and its value |
| Numbers | `kit-numbers` on a `dl` | A few figures side by side |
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

## Rules for a new part
- Only tokens (`var(--os-*)`) for colours, fonts and corners.
- It must read well in light and dark, at 390 pixels wide, and with a very long name.
- Add one only when two plugins need it. Until then the plugin draws its own.

## Permissions
None. It has no actions and stores no data.

## What it sends or publishes
Nothing.

## Settings
Settings, Appearance chooses the kit in use. Without one, plugins still show the same words, unstyled.
