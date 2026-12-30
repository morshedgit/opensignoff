// What an approval asks, in plain words: one question, one line about it,
// and what is new or risky. Written by the app from what the kernel gives,
// never by a plugin; a plugin's own words in it (an item's name) are marked.
// Everything else about the request is under Details (approvals.ts).
import { knownTrigger, SCOPES, triggerText } from "../../contract/v0/validate.ts";
import { SCREENS, type Block, type ScreensDecl } from "../../contract/v0/screens.ts";
import { bundleChanges, consentLines, hiddenLines } from "./approvals.ts";
import type { ShellApproval, ShellApprovalSummary } from "./client.ts";
import { h, type Child } from "./vdom.ts";
import { reveal } from "./visible.ts";

export type Risk = { readonly text: Child; readonly bad?: true };
export type Ask = {
  readonly line: Child;
  // What the list of risks is called, when it needs a name.
  readonly heading?: string;
  readonly risks: readonly Risk[];
  // What the AI's review left open, in the AI's words.
  readonly concerns?: readonly Child[];
};

const one = (v: unknown) => reveal(String(v ?? ""), { newlines: false });
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const num = (v: unknown) => (typeof v === "number" ? v : 0);
const count = (n: unknown, word: string, many = `${word}s`) => `${num(n).toLocaleString("en-US")} ${num(n) === 1 ? word : many}`;
const theirs = (v: unknown): Child => h("span", { class: "plugin-text inline", title: "Written by the plugin" }, one(v));
const names = (list: readonly string[]) => list.map(one).join(", ");
const title = new Map(SCOPES.map((s) => [s.name, s.title]));
const when = (on: unknown) => one(triggerText(on as never));
// An event a plugin is told about, in plain words.
const eventText = (type: string): string => {
  if (type === "crm.contact.deleted") return "a contact is deleted";
  const all = { event: type, filter: "*" };
  if (type.startsWith("crm.") || type.startsWith("email.") || type.startsWith("form.")) return knownTrigger(all) ? when(all).replace(" is reported opened (unreliable)", " is opened") : one(type);
  return `${one(type.split(".")[0])} reports "${one(type.split(".").slice(1).join("."))}"`;
};
// Every website, none left out: many addresses of one are one entry.
function sites(hosts: readonly string[]): string {
  const root = (host: string) => host.split(".").slice(-2).join(".");
  const size = new Map<string, number>();
  for (const x of hosts) if (!x.startsWith("*")) size.set(root(x), (size.get(root(x)) ?? 0) + 1);
  const many = (x: string) => !x.startsWith("*") && size.get(root(x))! > 3;
  return names([...new Set(hosts.map((x) => (many(x) ? `${size.get(root(x))} addresses of ${root(x)}` : x)))]);
}
const from = (s: unknown) => (isObj(s) ? `From ${s.name ? `${one(s.name)} <${one(s.address)}>` : one(s.address)}. ` : "No sender address is set. ");

// The question: what heads the approval in the list, on its card and on Home,
// from the ticket's line alone.
export function askTitle(a: Pick<ShellApprovalSummary, "summary" | "plugin" | "requestedBy"> & { readonly state?: string }): Child[] {
  const p = a.summary;
  const open = a.state === "pending" ? "?" : "";
  const who = one(a.plugin?.name);
  switch (p?.kind) {
    case "email_item":
      if (p.on && isObj(p.flow)) return ['Turn on "', theirs(p.item?.name), `"${open}`];
      return ['Send "', theirs(p.item?.name), p.on ? `" each time ${when(p.on)}${open}` : `" to ${count(p.recipients, "person", "people")}${open}`];
    case "share_item":
      return [`Give out download links to ${count(p.files, "file")} of "`, theirs(p.item?.name), `"${open}`];
    case "internal_item":
      return [`Email your team each time ${p.on ? when(p.on) : "its trigger fires"}${open}`];
    case "page_publish":
      return ["Publish the page ", h("code", {}, one(p.path)), open];
    case "http_send": {
      let host = "a website";
      try {
        host = new URL(String(p.url)).host;
      } catch {
        // The full request shows what the address is.
      }
      return [`Let ${who} send something to ${one(host)}${open}`];
    }
    case "request": {
      const r = isObj(a.requestedBy) && a.plugin?.name === "core" ? a.requestedBy : null;
      return [r ? (r.you ? "Your own request" : `${one(r.name || r.email || r.userId)} asks for your approval`) : `The plugin ${who} asks for your approval`];
    }
    case "plugin_install":
      return [`Add ${who} ${one(p.version ?? "?")}${open}`];
    case "plugin_uninstall":
      return [`Remove ${who}${p.deleteData === true ? " and delete its data" : ""}${open}`];
    case "plugin_upgrade":
      return [isObj(p.rollback) ? `Go back to ${who} ${one(p.rollback.restoredVersion)}${open}` : `Update ${who} to ${one(p.version ?? "?")}${open}`];
    case "sender_add":
      return [`Send emails from ${one(p.address)}${open}`];
    case "backup_destination":
      return [`Keep your backups ${p.destination === "plugin" ? `with ${one(p.plugin ?? "?")}` : "in this app's own storage"}${open}`];
    default:
      return [`Something from ${who}`];
  }
}

export function askOf(a: ShellApproval): Ask {
  const p = a.payload;
  const who = one(a.plugin?.name);
  switch (p?.kind) {
    case "email_item": {
      const risks: Risk[] = [];
      if (typeof p.senderChanged === "string") risks.push({ text: one(p.senderChanged), bad: true });
      if (p.purpose !== "marketing") risks.push({ text: "Sent without checking who agreed to marketing, so it must not promote anything." });
      if (!p.on && num(p.leftOut)) risks.push({ text: `${count(p.leftOut, "person has", "people have")} no email address and ${num(p.leftOut) === 1 ? "is" : "are"} left out.` });
      if (!p.on && num(p.missing)) risks.push({ text: `${count(p.missing, "person", "people")} in the audience no longer ${num(p.missing) === 1 ? "exists" : "exist"} and ${num(p.missing) === 1 ? "is" : "are"} skipped.` });
      const agreed = p.purpose === "marketing" ? "Only people who agreed to marketing get it. " : "";
      if (isObj(p.sender) && p.sender.replyTo && p.sender.replyTo !== p.sender.address) risks.push({ text: `Replies go to ${one(p.sender.replyTo)}.` });
      const tracked = [p.trackOpens === true ? "opens" : "", p.trackClicks === true ? "clicks" : ""].filter(Boolean).join(" and ");
      if (tracked) risks.push({ text: `It records ${tracked}.` });
      const flow = isObj(p.flow) ? p.flow : null;
      if (p.on && flow) return { line: [`Up to ${count(flow.maxEmails, "email")} to each person${num(flow.maxDays) ? `, over up to ${count(flow.maxDays, "day")}` : ""}, each time ${when(p.on)}. You see every email below. `, from(p.sender), agreed, "It runs until you withdraw it."], risks };
      risks.push({ text: "The plugin writes each person's email. You see examples, not every one." });
      if (p.on) return { line: ["One email to that person each time. ", from(p.sender), agreed, "It goes on until you withdraw it."], risks };
      return { line: [from(p.sender), agreed, "Once you approve, the plugin may send it to each person once. Changing it ends your approval."], risks };
    }
    case "share_item":
      return { line: "Anyone with a link can download the files shown here, as they are now.", risks: [{ text: `The plugin ${who} decides who gets a link.` }] };
    case "internal_item":
      return { line: [from(p.sender), `At most ${count(p.perDay, "time")} a day, to everyone listed below. It goes on until you withdraw it.`], risks: typeof (p as { senderChanged?: unknown }).senderChanged === "string" ? [{ text: one((p as { senderChanged?: unknown }).senderChanged), bad: true }] : [] };
    case "page_publish": {
      const f = isObj(p.form) ? p.form : null;
      const kept = [...(Array.isArray(f?.tags) && f.tags.length ? [`the tag ${names(f.tags as string[])}`] : []), ...(Array.isArray(f?.keep) ? (f.keep as { field?: unknown }[]).map((k) => one(k?.field)) : [])];
      return {
        line: "Anyone can open it. It goes live exactly as shown.",
        risks: [
          ...(isObj(p.replaces) ? [{ text: `It takes the place of the page that is live at this address, from the plugin ${one(p.replaces.plugin)}.` }] : []),
          ...(f
            ? [
                {
                  text: [
                    "If it has a form, whoever sends it is added to your contacts",
                    kept.length ? `, with ${kept.join(", ")}` : "",
                    ". ",
                    typeof f.consentText === "string" ? ["Ticking its box records this consent: ", theirs(f.consentText)] : "It records no consent to marketing.",
                  ],
                },
              ]
            : []),
        ],
      };
    }
    case "http_send": {
      const r: Record<string, unknown> = isObj(p.request) ? p.request : {};
      return { line: "Exactly what is shown below, once.", risks: typeof r.credential === "string" ? [{ text: `It uses the key you connected as ${one(r.credential)}.` }] : [] };
    }
    case "request":
      return { line: "What it is about is below, in their own words.", risks: [] };
    case "sender_add":
      return { line: Array.isArray(p.users) ? "Only the people named below may use it." : "Everyone in the workspace may use it.", risks: [{ text: one(p.checkedText) }] };
    case "backup_destination":
      return { line: "Every backup goes there from now on, locked with your key. Whoever keeps them can't read them.", risks: [] };
    case "plugin_uninstall": {
      const risks: Risk[] = [];
      const need = Array.isArray(p.usedBy) ? p.usedBy.filter((u) => isObj(u)) : [];
      if (p.deleteData === true) risks.push({ text: "Its data is deleted at once. This can't be undone.", bad: true });
      if (need.length) risks.push({ text: `${need.map((u) => one(u.displayName ?? u.plugin)).join(", ")} ${need.length === 1 ? "uses" : "use"} it and will lose what ${need.length === 1 ? "it gets" : "they get"} from it.`, bad: true });
      const ends = (p as { listEnds?: unknown }).listEnds;
      if (Array.isArray(ends) && ends.length) risks.push({ text: ends.length === 1 ? "1 approved automation that shows its lists stops." : `${count(ends.length, "approved automation")} that show its lists stop.`, bad: true });
      if (Array.isArray(p.livePages) && p.livePages.length) risks.push({ text: `${count(p.livePages.length, "live page")} it published ${p.livePages.length === 1 ? "is" : "are"} taken down.` });
      if (num(p.pendingTickets)) risks.push({ text: `${count(p.pendingTickets, "approval")} it is waiting for ${num(p.pendingTickets) === 1 ? "is" : "are"} withdrawn.` });
      if (num(p.runningWorkflows)) risks.push({ text: `${count(p.runningWorkflows, "follow-up")} it is running ${num(p.runningWorkflows) === 1 ? "stops" : "stop"}.` });
      if (Array.isArray(p.credentials) && p.credentials.length) risks.push({ text: `It loses what you connected: ${names(p.credentials as string[])}.` });
      if (num(p.activeSendApprovals)) risks.push({ text: `${count(p.activeSendApprovals, "approved send")} ${num(p.activeSendApprovals) === 1 ? "ends" : "end"}.` });
      return { line: p.deleteData === true ? "It stops working at once." : `It stops working at once. Its data is kept for ${Number(p.keepDays)} days, in case you add it again.`, risks };
    }
    case "plugin_install":
    case "plugin_upgrade":
      return askPlugin(p);
    default:
      return { line: "This app does not know this kind of request.", risks: [] };
  }
}

// Which of the app's screens a layout arranges, and what it leaves out.
function screensOf(screens: ScreensDecl): string {
  const known = Object.entries(screens).filter(([id]) => Object.hasOwn(SCREENS, id));
  const out = known.flatMap(([id, s]) => (s.hide ?? []).map((n) => `${SCREENS[id].pieces[n]?.title ?? one(n)} on ${SCREENS[id].title}`));
  const inFold = (id: string, blocks: readonly Block[], folded: boolean): string[] =>
    (Array.isArray(blocks) ? blocks : []).flatMap((b) => {
      if (typeof b === "string" || "piece" in b) {
        const p = SCREENS[id].pieces[typeof b === "string" ? b : b.piece];
        return folded && p && (p.rule === "top" || p.rule === "show") ? [`${p.title} on ${SCREENS[id].title}`] : [];
      }
      return "columns" in b ? b.columns.flatMap((x: Block[]) => inFold(id, x, folded)) : inFold(id, b.blocks, folded || "fold" in b);
    });
  const folds = known.flatMap(([id, s]) => inFold(id, s.blocks, false));
  return `Rearrange these screens: ${known.map(([id]) => SCREENS[id].title).join(", ")}${out.length ? `. It leaves out: ${out.join(", ")}` : ""}${folds.length ? `. It folds away: ${folds.join(", ")}` : ""}`;
}

type PluginPayload = Extract<ShellApproval["payload"], { kind: "plugin_install" | "plugin_upgrade" }>;
function askPlugin(p: PluginPayload): Ask {
  const upgrade = p.kind === "plugin_upgrade";
  const c = bundleChanges(upgrade ? p.installed : null, p.next);
  const m = c.manifest;
  const risks: Risk[] = [];
  const bad = (text: Child) => void risks.push({ text, bad: true });
  const add = (text: Child) => void risks.push({ text });
  const hidden = hiddenLines(p.next).length;
  if (hidden) bad(`${count(hidden, "line")} of its files ${hidden === 1 ? "has" : "have"} hidden characters, which can hide code. Details show them.`);
  // What goes away or stops comes before what it may do.
  if (isObj(p.catalog) && p.catalog.replacesOwn === true) bad("It replaces your own version. Changes made in this workspace are lost.");
  if (!upgrade && isObj(p.keptData)) {
    const k = p.keptData;
    const gone = k.exists === false;
    if (k.choice === "restore") {
      if (gone) add("The data kept from last time is gone, so it starts empty.");
      else add("It gets back the data kept from last time, with every record in it.");
      if (k.exists === true && k.sameCode !== true) bad("Its code is different from the plugin that kept that data, and it would read and change all of it.");
      const missed = isObj(k.missedDeletions) ? num(k.missedDeletions.count) : 0;
      if (missed) bad(`${count(missed, "person", "people")} you deleted on request may be in that data, and would come back.`);
    } else if (k.choice === "clean") {
      if (!gone) bad("The data kept from last time is deleted. This can't be undone.");
    } else if (k.exists === true) bad("Data from last time is kept, and this request doesn't say whether to use or delete it.");
  }
  if (upgrade && Array.isArray(p.usesLosses) && p.usesLosses.length) bad(`${p.usesLosses.map((u) => one(u.displayName ?? u.plugin)).join(", ")} ${p.usesLosses.length === 1 ? "loses" : "lose"} something they get from it.`);
  const ends = upgrade ? p.listEnds : undefined;
  if (Array.isArray(ends) && ends.length) bad(ends.length === 1 ? "1 approved automation that shows its lists stops." : `${count(ends.length, "approved automation")} that show its lists stop.`);
  if (upgrade && isObj(p.sendApprovals) && num(p.sendApprovals.end)) bad(`${count(p.sendApprovals.end, "approved send")} ${num(p.sendApprovals.end) === 1 ? "ends" : "end"}.`);
  if (upgrade && isObj(p.rollback) && Array.isArray(p.rollback.newerMigrations) && p.rollback.newerMigrations.length) bad("It goes back to earlier code, but its data was changed for the newer version, so it may fail. Check it after approving.");
  else if (upgrade && isObj(p.rollback)) add("It goes back to earlier code. Its data stays as it is now.");
  for (const u of Array.isArray(p.worksWith) ? p.worksWith : []) if (isObj(u) && u.required === true && u.installed === false) bad(`It needs ${one(u.plugin)}, which is not installed${u.waiting ? " yet: its own approval waits" : ""}.`);
  // What it may do that it could not before: every new permission, website,
  // key, event and detail, by the names the Details explain.
  for (const s of consentLines(c.addedScopes)) if (s !== "events.subscribe" || !c.addedSubscriptions.length) add(one(title.get(s) ?? s));
  if (c.addedHosts.length) add(`Reach ${sites(c.addedHosts)}`);
  if (c.addedWebsite) add("Read one website that you name");
  if (c.addedCredentials.length) add(`Use a key you connect: ${names(c.addedCredentials)}`);
  if (c.changedCredentials.length) bad(`Send a key you connected somewhere new, or in a new way: ${names(c.changedCredentials)}`);
  if (c.addedSubscriptions.length) add(`Be told when: ${c.addedSubscriptions.map(eventText).join(", ")}`);
  if (c.changedFields.length) add(`Keep on each contact: ${names(c.changedFields)}`);
  if (c.changedFileFields.length) add(`Keep on each file: ${names(c.changedFileFields)}`);
  if (c.widenedRoles.length) bad(`Let more of your team run: ${names(c.widenedRoles)}`);
  if (c.loosenedEvents.length) bad(`Share with more plugins: ${names(c.loosenedEvents)}`);
  const stored = upgrade && (c.report as { changedStore?: boolean }).changedStore === true;
  if (stored) add("What it keeps in the app, or when it may ask to send, changed. Details say how.");
  const before = c.before;
  const was = (v: unknown) => JSON.stringify(v ?? null);
  // Its own code on the app's screens: each new or changed one.
  const old = before?.experiences ?? [];
  const screens = (m?.experiences ?? []).filter((e) => was(old.find((o) => o.id === e.id)) !== was(e));
  if (screens.length) add([`${upgrade ? "New or changed" : "Show"} screens of its own inside the app: `, screens.map((e, i) => [i ? ", " : "", theirs(e.title)])]);
  const recoded = upgrade ? (m?.experiences ?? []).filter((e) => !screens.includes(e) && p.installed[`experiences/${e.id}.js`] !== p.next[`experiences/${e.id}.js`]) : [];
  if (recoded.length) add(["Run new code on its own screens inside the app: ", recoded.map((e, i) => [i ? ", " : "", theirs(e.title)])]);
  // Values it says no visitor typed may stand in an email's subject.
  const makes = (x: typeof m) => (x?.events?.emits ?? []).flatMap((e) => (typeof e === "object" && e !== null ? ((e as { ownValues?: string[] }).ownValues ?? []).map((n) => `${(e as { type: string }).type}: ${n}`) : []));
  const values = makes(m).filter((x) => !makes(before).includes(x));
  if (values.length) (upgrade ? bad : add)(`Say these values are its own, so they may stand in an email's subject: ${names([...new Set(values.map((x) => x.split(": ")[1]))])}`);
  if (m?.theme && was(m.theme) !== was(before?.theme)) {
    add("Change the app's colours and fonts for everyone");
    const google = m.theme.fonts?.google ?? [];
    if (google.length && was(google) !== was(before?.theme?.fonts?.google)) add(`Load fonts from Google for everyone who opens the app: ${names(google)}`);
  }
  const css = (b: Record<string, unknown> | null) => was([b?.["kit.css"], b?.["parts.json"]]);
  if (m?.kit && (m.kit !== before?.kit || css(upgrade ? p.installed : null) !== css(p.next))) {
    // The app's screens have the catalog's own kit already.
    add(m.kit === "app" && !(m.name === "design-kit" && isObj(p.catalog)) ? "Change how every screen looks, approvals and sign-in included" : "Change how what plugins draw looks");
  }
  if (m?.layout && was(m.layout) !== was(before?.layout)) {
    if (m.layout.screens) add(screensOf(m.layout.screens));
    if (m.layout.sections || m.layout.home || m.layout.lists) add("Rearrange the menu, the cards on Home or how lists are shown");
  }
  if (upgrade && ((before?.theme && !m?.theme) || (before?.kit && !m?.kit) || (before?.layout && !m?.layout))) add("It no longer changes the look: what it set goes back to the app's own");
  if (upgrade && c.needsConsent && !risks.length) add("Something in it needs your yes. Details say what.");
  const r = isObj(p.review) ? p.review : null;
  const concerns = r && Array.isArray(r.concerns) ? r.concerns : [];
  const review = r ? `The AI's review: ${concerns.length ? `${count(concerns.length, "concern")} left. ` : "no concerns left. "}` : isObj(p.catalog) ? "It comes with this app's catalog. " : "No review came with it. ";
  const said = before?.version && upgrade ? `You have ${one(before.version)}. ` : "";
  return {
    line: [said, review, r && r.sawPictures === false ? "The reviewer did not see its screens. " : "", upgrade && !risks.length ? "Its code changed. It asks for no new permissions." : ""],
    ...(risks.length ? { heading: upgrade ? "New in this version" : "What it may do" } : {}),
    risks,
    ...(concerns.length ? { concerns: concerns.map((x) => h("span", { class: "plugin-text inline", title: "Written by the AI that asked" }, one(x.concern))) } : {}),
  };
}
