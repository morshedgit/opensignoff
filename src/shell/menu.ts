// What the menu does in the browser (issue #210): the phone's slide-in menu.
// Everything here changes the page in place and never re-renders it, so a
// half-written comment or form is not lost. The next render draws the menu
// closed.
//
// Keyboard and screen readers: the menu button is a button with
// aria-expanded; opening the menu moves focus into it and makes the page
// behind it inert; Escape, the dimmed area and choosing a link close it;
// closing by Escape or the dimmed area gives focus back to the button.

// From this width the menu is a column beside the page (shell.css).
// The same query as the stylesheet's phone rules, so the two never disagree.
const PHONE = "(max-width: 800px)";

export function installMenu(doc: Document, win: Window): void {
  const frame = () => doc.getElementById("frame");
  const isOpen = () => frame()?.classList.contains("menu-open") ?? false;

  function setOpen(open: boolean, moveFocus: boolean): void {
    const f = frame();
    const button = doc.getElementById("menu-button");
    const side = doc.getElementById("sidebar");
    if (!f || !button || !side) return;
    f.classList.toggle("menu-open", open);
    button.setAttribute("aria-expanded", open ? "true" : "false");
    const scrim = doc.getElementById("menu-scrim");
    if (scrim) scrim.hidden = !open;
    const page = doc.getElementById("page");
    if (page) page.inert = open;
    if (!moveFocus) return;
    if (open) (side.querySelector<HTMLElement>('a[aria-current="page"]') ?? side.querySelector<HTMLElement>("a, button"))?.focus();
    else button.focus();
  }

  doc.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.closest("#menu-button")) return setOpen(!isOpen(), true);
    if (target.closest("#menu-scrim")) return setOpen(false, true);
    // A link in the menu opens its page; the menu must not stay over it, also
    // when the link is the open page and nothing re-renders.
    if (isOpen() && target.closest("#sidebar a")) setOpen(false, false);
  });
  doc.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && isOpen()) setOpen(false, true);
  });
  // Turning the phone or widening the window past the phone layout: the
  // column is back, so nothing may stay inert.
  const mq = win.matchMedia(PHONE);
  mq.addEventListener("change", () => {
    if (!mq.matches) setOpen(false, false);
  });
}
