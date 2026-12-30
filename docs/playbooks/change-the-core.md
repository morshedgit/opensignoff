# Playbook: change the core

The core is shared by every plugin and every workspace, so a change here is rare.

1. **Ask if a plugin could do it.** If yes, stop: that is `build-a-plugin`, or `change-the-design` for how something looks or where it sits. A new menu item, screen, colour or card is never a reason to change the core.
2. **If the core must open something, open it once and for every plugin.** Never for one plugin by name.
3. **Read** `CLAUDE.md`, `docs/kernel.md` and `docs/principles.md`.
4. **Work in a branch.** Run `npm test`, and look at the screens you touched with `node scripts/sandbox.ts --all --shots shots`.
5. **Have it reviewed** by an agent that did not write it, against the principles, then open a pull request.
