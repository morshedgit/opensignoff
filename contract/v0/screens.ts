// The app's own screens as data (docs/contract.md section 3, layout.screens):
// what each one is made of and what must always hold. A layout plugin
// arranges the pieces; the app draws them, so a layout never sees what is in
// a piece. The validator, the kernel and the app share this table.
//
// How each piece must be shown:
//   top     first on the screen, in the open: what a person decides about
//   show    in the open, never folded or left out
//   reach   somewhere on the screen; it may be folded
//   free    a layout may fold it, leave it out, or draw it with a component
//           of the design kit
export type PieceRule = "top" | "show" | "reach" | "free";
export type ScreenDecl = {
  title: string;
  // Asked before anyone is signed in: its arrangement is public.
  public?: true;
  // A decision, or who gets in and what runs: no headings of the layout's
  // own, so nothing but the app's words stands there. Elsewhere a heading is
  // marked as the plugin's.
  plain?: true;
  // Its pieces, by id. `items`: a list of short lines a kit component can
  // draw (`as`).
  pieces: Record<string, { title: string; rule: PieceRule; items?: true }>;
};
const p = (title: string, rule: PieceRule, items?: true) => ({ title, rule, ...(items ? { items } : {}) });
const title = p("The title", "show");
const intro = p("The line under the title", "free");

export const SCREENS: Readonly<Record<string, ScreenDecl>> = {
  "sign-in": { title: "Sign in", public: true, plain: true, pieces: { title, note: p("Why it asks", "show"), providers: p("Sign in with another account", "show"), password: p("Email and password", "show"), links: p("Set up, join or recover", "reach") } },
  setup: { title: "Set up the workspace", public: true, plain: true, pieces: { title, intro, form: p("The form", "show"), links: p("Back to sign in", "reach") } },
  join: { title: "Join the workspace", public: true, plain: true, pieces: { title, intro, form: p("The form", "show"), links: p("Back to sign in", "reach") } },
  recover: { title: "Recover a sign-in", public: true, plain: true, pieces: { title, intro: p("What it does", "show"), form: p("The form", "show"), links: p("Back to sign in", "reach") } },
  authorize: { title: "Allow an AI app", plain: true, pieces: { title: p("The question", "top"), facts: p("Which app, and what it gets", "top"), decision: p("Allow or deny", "show") } },
  approval: { title: "One approval", plain: true, pieces: { ask: p("What happens, to whom and how many", "top"), risks: p("What is new or risky", "top"), content: p("What goes out", "show"), decision: p("The buttons", "show"), details: p("Everything else", "reach") } },
  approvals: { title: "Approvals", plain: true, pieces: { title, tabs: p("Waiting, all, asked by you", "show"), list: p("The approvals", "show"), more: p("Show more", "reach") } },
  home: { title: "Home", plain: true, pieces: { title, tabs: p("Today and Activity", "reach"), waiting: p("Waiting for a decision", "show"), failures: p("Approved, but failed", "show"), sends: p("Messages sent today", "free", true), plugins: p("Cards from plugins", "free", true) } },
  activity: { title: "Activity", pieces: { title, tabs: p("Today and Activity", "reach"), intro, list: p("What ran", "show") } },
  contacts: { title: "Contacts", pieces: { title, intro, add: p("The form to add a contact", "show"), search: p("Search and Add a contact", "show"), filters: p("Filters", "reach"), list: p("The people", "show") } },
  contact: { title: "One contact", pieces: { title: p("The name", "show"), details: p("Email, phone and Edit", "show"), fields: p("Details plugins keep", "free", true), actions: p("What plugins can do", "reach"), consent: p("Marketing consent", "show"), delete: p("Delete on request", "reach") } },
  suppressed: { title: "Suppressed", pieces: { title, intro, check: p("Check an address", "show"), bounced: p("Bounced or marked as spam", "show"), deleted: p("Deleted on request", "show") } },
  media: { title: "Media", pieces: { title, intro, upload: p("Add a file", "reach"), filters: p("Search and filters", "show"), files: p("The files and the open one", "show") } },
  list: { title: "A list a plugin keeps", pieces: { title: p("The title and New", "show"), tabs: p("Lists that belong together", "show"), numbers: p("Its numbers", "free"), items: p("The items", "show") } },
  item: { title: "One item of a plugin", pieces: { main: p("The item, its state, Save and Delete", "show"), related: p("Related records", "free"), uses: p("What it uses", "free"), usedby: p("What uses it", "free") } },
  plugins: { title: "Plugins", plain: true, pieces: { title, list: p("The plugins", "show"), add: p("Add a plugin", "reach"), kept: p("Data of removed plugins", "reach") } },
  catalog: { title: "Catalog", plain: true, pieces: { title, intro, list: p("The plugins to add", "show") } },
  plugin: { title: "One plugin", plain: true, pieces: { title: p("Its name and whether it works", "show"), about: p("What it does", "free"), places: p("Where its things are", "free"), tabs: p("Its pages", "show"), page: p("Its settings", "show"), setup: p("Its keys and website", "show"), manage: p("Permissions, log and Uninstall", "reach") } },
  business: { title: "Business", pieces: { title, intro, identity: p("Name and address", "show"), sender: p("Where emails come from", "show"), senders: p("Other senders", "reach") } },
  sending: { title: "Sending limits", pieces: { title, today: p("Sent today, and the limit", "show"), limits: p("The limits", "show"), history: p("Who changed what", "free") } },
  appearance: { title: "Appearance", pieces: { title, choices: p("Light or dark, theme and layout", "show"), more: p("Themes and components", "reach"), developer: p("The design kit", "reach") } },
  team: { title: "Team", plain: true, pieces: { title, people: p("The people", "show"), invite: p("Invite someone", "reach") } },
  "sign-in-settings": { title: "Sign-in", plain: true, pieces: { title, intro, passwords: p("Passwords", "show"), providers: p("Other ways to sign in", "show"), form: p("The provider being set up", "show"), add: p("Add another way", "reach") } },
  "ai-apps": { title: "AI apps", plain: true, pieces: { title, intro, connect: p("Connect an app", "reach"), apps: p("The connected apps", "show"), ended: p("Apps you disconnected", "free") } },
  backups: { title: "Backups", plain: true, pieces: { title, intro, health: p("The last good backup, and a missed one", "show"), now: p("Back up now", "reach"), key: p("The key", "show"), place: p("Where they go", "show"), schedule: p("When they run", "show"), history: p("History", "reach"), restore: p("Restore", "reach"), keys: p("The key of your connected services", "show") } },
  profile: { title: "Profile", plain: true, pieces: { title, person: p("Who you are", "show"), ways: p("How you sign in", "show"), link: p("Link an account", "reach"), apps: p("AI apps signed in as you", "show") } },
};

// ---------------------------------------------------------------- a layout's arrangement

// A piece by its id; a piece drawn with a kit component; blocks side by
// side; blocks in a card; blocks folded behind a line.
export type Block = string | { piece: string; as: string } | { columns: Block[][]; wide?: number } | { card: string; blocks: Block[] } | { fold: string; blocks: Block[] };
export type Arrangement = {
  blocks: Block[];
  // Free pieces it leaves out on purpose. A piece it neither places nor
  // hides (one a later release adds) stands at the end.
  hide?: string[];
  width?: "narrow" | "normal" | "wide";
  center?: boolean;
};
export type ScreensDecl = Record<string, Arrangement>;

const MAX_BLOCKS = 60;
const MAX_DEPTH = 4;
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const only = (v: Record<string, unknown>, keys: readonly string[]) => Object.keys(v).every((k) => keys.includes(k));

// Why an arrangement is refused; `label` says why a heading cannot be used.
export function screenProblems(screens: unknown, label: (s: string) => string | null): { path: string; message: string }[] {
  const out: { path: string; message: string }[] = [];
  if (!obj(screens)) return [{ path: "", message: "screens is { <screen>: { blocks: [...] } }" }];
  for (const [id, a] of Object.entries(screens)) {
    const at = `/${id}`;
    const bad = (message: string, path = "") => void out.push({ path: at + path, message });
    if (!Object.hasOwn(SCREENS, id)) {
      bad(`${id} is not a screen of the app; its screens are ${Object.keys(SCREENS).join(", ")}`);
      continue;
    }
    const screen = SCREENS[id];
    if (!obj(a) || !Array.isArray(a.blocks) || !a.blocks.length || !only(a, ["blocks", "hide", "width", "center"])) {
      bad("a screen is { blocks: [...], hide?: [...], width?, center? }");
      continue;
    }
    if (a.width !== undefined && !["narrow", "normal", "wide"].includes(a.width as string)) bad("width is narrow, normal or wide", "/width");
    if (a.center !== undefined && typeof a.center !== "boolean") bad("center is true or false", "/center");
    const seen = new Set<string>();
    let count = 0;
    let past = false; // a piece that is not a top one was placed
    const place = (name: unknown, path: string, folded: boolean, inside: boolean, as?: unknown) => {
      if (typeof name !== "string" || !Object.hasOwn(screen.pieces, name)) return bad(`${JSON.stringify(name)} is not a piece of this screen; its pieces are ${Object.keys(screen.pieces).join(", ")}`, path);
      const piece = screen.pieces[name];
      if (seen.has(name)) return bad(`${name} is placed twice`, path);
      seen.add(name);
      if (folded && (piece.rule === "top" || piece.rule === "show")) bad(`${name} (${piece.title}) must stay in the open, not in a fold`, path);
      if (piece.rule === "top" && (inside || past)) bad(`${name} (${piece.title}) comes first, before everything else and not inside a block`, path);
      if (piece.rule !== "top") past = true;
      if (as !== undefined) {
        if (typeof as !== "string" || !/^kit-[a-z][a-z0-9-]{0,39}$/.test(as)) bad("as names a component of the design kit, such as kit-timeline", path);
        else if (piece.rule !== "free" || !piece.items) bad(`${name} keeps the app's own component; as is for ${Object.entries(screen.pieces).filter(([, x]) => x.items).map(([n]) => n).join(", ") || "no piece of this screen"}`, path);
      }
    };
    const walk = (blocks: unknown, path: string, depth: number, folded: boolean): void => {
      if (!Array.isArray(blocks)) return bad("blocks is a list", path);
      if (depth > MAX_DEPTH) return bad(`blocks are at most ${MAX_DEPTH} deep`, path);
      blocks.forEach((b: unknown, i) => {
        const here = `${path}/${i}`;
        if (++count > MAX_BLOCKS) return void (count === MAX_BLOCKS + 1 && bad(`a screen has at most ${MAX_BLOCKS} blocks`, here));
        const inside = depth > 0;
        if (typeof b === "string") return place(b, here, folded, inside);
        if (!obj(b)) return bad("a block is a piece's name, { piece, as }, { columns }, { card, blocks } or { fold, blocks }", here);
        if ("piece" in b && only(b, ["piece", "as"])) return place(b.piece, here, folded, inside, b.as ?? null);
        if ("columns" in b && only(b, ["columns", "wide"])) {
          const cols = b.columns;
          if (!Array.isArray(cols) || cols.length < 2 || cols.length > 3) return bad("columns is two or three lists of blocks", here);
          if (b.wide !== undefined && !(Number.isInteger(b.wide) && (b.wide as number) >= 0 && (b.wide as number) < cols.length)) bad("wide is the number of the column that takes more room, from 0", here);
          return cols.forEach((c, j) => walk(c, `${here}/columns/${j}`, depth + 1, folded));
        }
        for (const kind of ["card", "fold"] as const) {
          if (!(kind in b)) continue;
          if (!only(b, [kind, "blocks"])) return bad(`a ${kind} is { ${kind}: "<heading>", blocks: [...] }`, here);
          const text = b[kind];
          // A decision and a sign-in show no words but the app's.
          if (typeof text !== "string" || (kind === "fold" && text === "")) bad(`${kind} is its heading`, here);
          else if (screen.plain && text !== "") bad("this screen shows only the app's own words, so a layout adds no heading here", here);
          else if (text !== "") {
            const why = label(text);
            if (why) bad(why, here);
          }
          return walk(b.blocks, `${here}/blocks`, depth + 1, folded || kind === "fold");
        }
        bad("a block is a piece's name, { piece, as }, { columns }, { card, blocks } or { fold, blocks }", here);
      });
    };
    walk(a.blocks, "/blocks", 0, false);
    const hide = a.hide ?? [];
    if (!Array.isArray(hide)) bad("hide is a list of pieces", "/hide");
    else
      for (const n of hide) {
        if (typeof n !== "string" || !Object.hasOwn(screen.pieces, n)) bad(`${JSON.stringify(n)} is not a piece of this screen`, "/hide");
        else if (screen.pieces[n].rule !== "free") bad(`${n} (${screen.pieces[n].title}) can't be left out`, "/hide");
        else if (seen.has(n)) bad(`${n} is both placed and hidden`, "/hide");
      }
    const missing = Object.entries(screen.pieces).filter(([n, x]) => x.rule !== "free" && !seen.has(n));
    if (missing.length) bad(`it leaves out ${missing.map(([n, x]) => `${n} (${x.title})`).join(", ")}, which must be on the screen`, "/blocks");
  }
  return out;
}

// ---------------------------------------------------------------- a kit component for a list of lines

// What a piece with `items` holds, and what a component's template may show
// of each: {{title}}, {{text}}, {{when}}, and {{tone}} in a class (good,
// wait or bad). The element with the class `each` is drawn once per line.
export type PieceItem = { title: string; text?: string; when?: string; tone?: "good" | "wait" | "bad" };
export type TemplateNode = string | [string, [string, string][], TemplateNode[]];

const SLOT = /\{\{(title|text|when|tone)\}\}/g;
export function fillItems(nodes: readonly TemplateNode[], items: readonly PieceItem[]): TemplateNode[] {
  const words = (s: string, it: PieceItem | null, cls: boolean) => s.replace(SLOT, (_m, k: keyof PieceItem) => (!it || (k === "tone") !== cls ? "" : (it[k] ?? "")));
  const one = (n: TemplateNode, it: PieceItem | null): TemplateNode[] => {
    if (typeof n === "string") return [words(n, it, false)];
    const [tag, attrs, children] = n;
    const each = attrs.some(([k, v]) => k === "class" && v.split(/\s+/).includes("each"));
    const draw = (x: PieceItem | null): TemplateNode => [tag, attrs.map(([k, v]) => [k, words(v, x, k === "class")]), children.flatMap((c) => one(c, x))];
    return each && !it ? items.map(draw) : [draw(it)];
  };
  return nodes.flatMap((n) => one(n, null));
}
// Why a template cannot draw a list, or null. It holds no words of its own,
// no links and no pictures: on the app's screen they would read as the app's.
export function templateProblem(nodes: readonly TemplateNode[]): string | null {
  let each = 0;
  let title = 0;
  let own = false;
  const walk = (n: TemplateNode, inside: boolean): void => {
    if (typeof n === "string") {
      if (!/^[\s·•,.:;()|/–—-]*$/.test(n.replace(SLOT, ""))) own = true;
      return void (inside && n.includes("{{title}}") && title++);
    }
    if (n[0] === "a" || n[0] === "img" || n[1].some(([k]) => k !== "class")) own = true;
    const here = n[1].some(([k, v]) => k === "class" && v.split(/\s+/).includes("each"));
    if (here && !inside) each++;
    n[2].forEach((c) => walk(c, inside || here));
  };
  nodes.forEach((n) => walk(n, false));
  if (own) return "it holds only {{title}}, {{text}} and {{when}}, with no words, links, pictures or attributes of its own besides class";
  return each !== 1 ? "one element has the class each: it is drawn once per line" : title ? null : "the element with the class each shows {{title}}";
}
