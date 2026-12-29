// Writes src/styles/parts.css: how the app's own parts look, taken from the
// catalog's design kit. Run by scripts/build-shell.ts; the file is generated
// and committed, and a test keeps it equal.
import { readFileSync, writeFileSync } from "node:fs";
import { appLook } from "../worker/kernel/kit-look.ts";

const root = new URL("../", import.meta.url);
export const appParts = () => `/* Written by the build from catalog/design-kit/kit.css. Change that file, not this one. */\n@layer base, parts, kit;\n@layer parts {\n${appLook(readFileSync(new URL("catalog/design-kit/kit.css", root), "utf8"))}}\n`;
export function writeAppParts(): void {
  writeFileSync(new URL("src/styles/parts.css", root), appParts());
}
