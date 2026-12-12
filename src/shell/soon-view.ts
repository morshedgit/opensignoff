// A screen that does not exist yet (issue #210): `#/<area>/<id>` for the
// entries of areas.ts marked `soon`. It is fixed text from the shell: what
// will live there, and that it arrives as a plugin. It asks the kernel for
// nothing and shows nothing a plugin wrote.
import { visibleItems, type Area, type AreaItem } from "./areas.ts";
import type { Role } from "./client.ts";
import { h, type VNode } from "./vdom.ts";

export function soonView(area: Area, item: AreaItem, role: Role): VNode {
  const others = visibleItems(area, role).filter((i) => i.id !== item.id);
  const how = `soon-how-${area.id}-${item.id}`;
  return h(
    "section",
    { class: "soon-page", id: `soon-${area.id}-${item.id}` },
    h("h1", {}, item.label),
    h(
      "div",
      { class: "card empty dashed" },
      h("p", { class: "chips" }, h("span", { class: "badge" }, "Not installed yet"), h("span", { class: "badge" }, "Arrives as a plugin")),
      h("h2", {}, item.soon?.lead ?? ""),
      h("p", { class: "muted" }, "What will live here:"),
      h("ul", {}, (item.soon?.points ?? []).map((p) => h("li", {}, p))),
      // Folded and unfolded in place by menu.ts, like the menu's sections.
      h("button", { type: "button", class: "fold", "aria-expanded": "false", "aria-controls": how }, h("span", { class: "when-closed" }, "How it arrives"), h("span", { class: "when-open" }, "Hide how it arrives")),
      h(
        "ol",
        { class: "steps", id: how, hidden: true },
        h("li", {}, "You describe what you need to your AI client, in your own words."),
        h("li", {}, "It writes a plugin against the opensignoff contract and previews it with no real data."),
        h("li", {}, "The install waits in Approvals with its permissions listed. Only an Owner can approve it."),
        h("li", {}, `Its pages then appear here, under ${area.label}, marked with the plugin's name.`),
      ),
    ),
    others.length
      ? h(
          "p",
          { class: "muted small" },
          `Other screens in ${area.label}: `,
          others.map((i, n) => [n ? ", " : null, h("a", { href: i.href }, i.label)]),
          ".",
        )
      : null,
  );
}
