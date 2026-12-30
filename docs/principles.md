# Principles

Ten rules for building opensignoff. The builder follows them, and a second agent reviews each change against them (`docs/playbooks/review-a-plugin.md`). They are guidance, not checks in the code: a good reason can beat any of them, and the reason goes in the review. A design has stricter ones of its own (`docs/playbooks/change-the-design.md`).

1. **Keep the core slim.** The core owns sign-in, contacts, files, approvals and running plugins safely. If a plugin can do it, a plugin does it.
2. **Use the design kit first.** Draw your own only when the kit can't show what the person needs. Draw it with the theme's tokens, and say what the kit was missing.
3. **A plugin's page manages the plugin.** Settings, health, permissions and its log go there. Campaigns, posts and pictures never do: they are in the menu.
4. **Use an area that is already in the menu.** Add a new one only when nothing fits, and say why. Use the words a marketer uses. One level of submenu.
5. **One thing, one card.** A card shows its name, where it stands and one or two facts. The rest is on its own page.
6. **Every item page reads the same.** First where it stands, then the thing itself, then what happened.
7. **Ask only what the person alone knows.** If the app knows it or can work it out, don't ask for it.
8. **Plain words first.** Ids, codes and addresses are folded under "Details for your developer".
9. **Use tokens for colours, fonts and sizes.** The only exception is something that would be wrong if the theme changed it, such as a paint sample, a logo or an email preview. If a token is missing, propose one for the design kit.
10. **Only the core draws approvals.** What a person signs off is always shown by the core, never by a plugin. A design may arrange and style it, but the question and what is new or risky stay first, in the open and easy to read.

The core's own pages follow the same rules. What most people never need sits in a fold (`Folds` in `src/shell/common.ts`), and a form that is rarely used opens from a button.

## How the look fits together

| Layer | What it is | Who owns it |
| --- | --- | --- |
| Tokens | Colours, fonts, spacing and corners (`--os-*`) | The theme (a plugin) |
| Design kit | Ready-made parts built from tokens: a card, a button, a status, facts, an empty screen | A plugin with `"kit": "app"`, a `kit.css` and a `parts.json` |
| Screens | Kit parts and, in a plugin, its own drawing | The core for its own, each plugin for its own |

The core passes the tokens and the active kit to every plugin card and View, and draws its own screens with the same parts. A kit can change anything about how they look; what it should leave alone is in `docs/playbooks/change-the-design.md`. See them all in Settings, Appearance, Components.
