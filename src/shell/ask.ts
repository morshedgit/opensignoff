// What an approval asks, in plain words: one question, one line about it,
// and what is new or risky. Written by the app from what the kernel gives,
// never by a plugin; a plugin's own words in it (an item's name) are marked.
// Everything else about the request is under Details (approvals.ts).
import { SCOPES, triggerText } from "../../contract/v0/validate.ts";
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
};

const one = (v: unknown) => reveal(String(v ?? ""), { newlines: false });
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const num = (v: unknown) => (typeof v === "number" ? v : 0);
const count = (n: unknown, word: string, many = `${word}s`) => `${num(n).toLocaleString("en-US")} ${num(n) === 1 ? word : many}`;
const theirs = (v: unknown): Child => h("span", { class: "plugin-text inline", title: "Written by the plugin" }, one(v));
const names = (list: readonly string[]) => list.map(one).join(", ");
const title = new Map(SCOPES.map((s) => [s.name, s.title]));
const when = (on: unknown) => one(triggerText(on as never));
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
      if (p.on && isObj(p.flow)) return { line: [`Up to ${count(p.flow.maxEmails, "email")} to each person, each time ${when(p.on)}. `, from(p.sender), agreed, "It runs until you withdraw it."], risks };
      if (p.on) return { line: ["One email to that person each time. ", from(p.sender), agreed, "It goes on until you withdraw it."], risks };
      return { line: [from(p.sender), agreed, "Each person gets it once, after you approve."], risks };
    }
    case "share_item":
      return { line: "Anyone with a link can download the files shown here, as they are now.", risks: [{ text: `The plugin ${who} decides who gets a link.` }] };
    case "internal_item":
      return { line: [from(p.sender), `At most ${count(p.perDay, "email")} a day. It goes on until you withdraw it.`], risks: typeof (p as { senderChanged?: unknown }).senderChanged === "string" ? [{ text: one((p as { senderChanged?: unknown }).senderChanged), bad: true }] : [] };
    case "page_publish":
      return { line: "Anyone can open it. It goes live exactly as shown.", risks: [...(isObj(p.replaces) ? [{ text: "It takes the place of the page that is live at this address." }] : []), ...(isObj(p.form) ? [{ text: "Whoever sends its form is added to your contacts." }] : [])] };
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
      if (Array.isArray(ends) && ends.length) risks.push({ text: `${count(ends.length, "approved automation")} that show its lists stop.`, bad: true });
      if (Array.isArray(p.livePages) && p.livePages.length) risks.push({ text: `${count(p.livePages.length, "live page")} it published ${p.livePages.length === 1 ? "is" : "are"} taken down.` });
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
  if (!upgrade && isObj(p.keptData)) (p.keptData.choice === "restore" ? add : bad)(p.keptData.choice === "restore" ? "It gets back the data kept from last time." : "The data kept from last time is deleted.");
  if (upgrade && Array.isArray(p.usesLosses) && p.usesLosses.length) bad(`${p.usesLosses.map((u) => one(u.displayName ?? u.plugin)).join(", ")} ${p.usesLosses.length === 1 ? "loses" : "lose"} something they get from it.`);
  const ends = upgrade ? p.listEnds : undefined;
  if (Array.isArray(ends) && ends.length) bad(`${count(ends.length, "approved automation")} that show its lists stop.`);
  if (upgrade && isObj(p.sendApprovals) && num(p.sendApprovals.end)) bad(`${count(p.sendApprovals.end, "approved send")} ${num(p.sendApprovals.end) === 1 ? "ends" : "end"}.`);
  if (upgrade && isObj(p.rollback)) add("It goes back to earlier code. Its data stays as it is now.");
  for (const u of Array.isArray(p.worksWith) ? p.worksWith : []) if (isObj(u) && u.required === true && u.installed === false) bad(`It needs ${one(u.plugin)}, which is not installed${u.waiting ? " yet: its own approval waits" : ""}.`);
  // What it may do that it could not before: every new permission, website,
  // key, event and detail, by the names the Details explain.
  for (const s of consentLines(c.addedScopes)) add(one(title.get(s) ?? s));
  if (c.addedHosts.length) add(`Reach ${names(c.addedHosts)}`);
  if (c.addedWebsite) add("Read one website that you name");
  if (c.addedCredentials.length) add(`Use a key you connect: ${names(c.addedCredentials)}`);
  if (c.changedCredentials.length) bad(`Send a key you connected somewhere new, or in a new way: ${names(c.changedCredentials)}`);
  if (upgrade && c.addedSubscriptions.length) add(`Be told about more: ${names(c.addedSubscriptions)}`);
  if (c.changedFields.length) add(`Keep on each contact: ${names(c.changedFields)}`);
  if (c.changedFileFields.length) add(`Keep on each file: ${names(c.changedFileFields)}`);
  if (c.widenedRoles.length) bad(`Let more of your team run: ${names(c.widenedRoles)}`);
  if (c.loosenedEvents.length) bad(`Share with more plugins: ${names(c.loosenedEvents)}`);
  const stored = upgrade && (c.report as { changedStore?: boolean }).changedStore === true;
  if (stored) add("What it keeps in the app, or when it may ask to send, changed. Details say how.");
  if (upgrade && c.needsConsent && !risks.length) add("Something in it needs your yes. Details say what.");
  const before = c.before;
  if (m?.theme && !before?.theme) add("Change the app's colours and fonts for everyone");
  if (m?.kit === "app" && before?.kit !== "app") add("Change how the app's cards, buttons and other parts look");
  if (m?.layout && JSON.stringify(m.layout) !== JSON.stringify(before?.layout)) add(m.layout.screens ? "Rearrange the app's screens and menu" : "Rearrange the menu and Home");
  const r = isObj(p.review) ? p.review : null;
  const concerns = r && Array.isArray(r.concerns) ? r.concerns.length : 0;
  const review = r ? `The AI's review: ${concerns ? `${count(concerns, "concern")} left, see Details` : "no concerns left"}. ` : isObj(p.catalog) ? "It comes with this app's catalog. " : "No review came with it. ";
  const said = c.before?.version && upgrade ? `You have ${one(c.before.version)}. ` : "";
  return {
    line: [said, review, r && r.sawPictures === false ? "The reviewer did not see its screens. " : "", upgrade && !risks.length ? "It asks for nothing new." : ""],
    ...(risks.length ? { heading: upgrade ? "New in this version" : "What it may do" } : {}),
    risks,
  };
}
