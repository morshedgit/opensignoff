// Settings, Backups (issue #351, docs/kernel.md section 34), Owner only.
// Three steps until backups run: the key (shown once), the place (approved
// once) and turning it on. After that the last good backup and Back up now
// come first, and each step is one line that says how it stands. Folded: the
// exact schedule and how many to keep, the history, and a restore: pick a
// backup, enter the key, a dry run first, then the restore into an empty
// workspace or, confirmed, over this one after a safety backup (issue
// #400), and what to set up again. The kernel enforces every rule; this
// screen says them plainly.
import { KernelApiError, type BackupNextPlace, type BackupOverview, type BackupRun, type BackupStopped, type KernelClient, type WorkspaceUser } from "./client.ts";
import { errorBox, errorMessages, Folds } from "./common.ts";
import { formatValue, type FormatOptions } from "./format.ts";
import { h, hOn, type FormValues, type Child, type VNode } from "./vdom.ts";
import { lines, screen } from "./arrange.ts";
import { reveal } from "./visible.ts";

export type BackupsOptions = {
  client: KernelClient;
  onChange: () => void;
  format?: FormatOptions;
};

// Issue #366: a status is shown next to what made it: the destination's
// answer by its form, Back up now's by its button (a page drawn again keeps
// its scroll, so a box at the top would be out of sight). `note` is a next
// step in plain words, not a failure.
type Status = { kind: "ok" | "error" | "note"; messages: string[]; at?: "destination" | "now" | "restore" | "vault-keys"; heading?: string };

// The answers of Back up now that say what to do first, not that it failed.
const NEXT_STEP_CODES = ["backup.no_destination", "backup.no_key"];

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const LOST_KEY = "Keep it somewhere safe outside this app, such as a password manager. We keep no copy: if the key is lost, every backup made with it can never be read or restored, by anyone.";
const KIND_WORDS: Record<BackupRun["kind"], string> = { backup: "Backup", dryrun: "Dry run", restore: "Restore" };
// How often the screen looks again while a run is going.
const POLL_MS = 3000;

export class BackupsView {
  readonly #o: BackupsOptions;
  #status: Status | undefined;
  readonly #folds = new Folds();
  // The key just created: shown on this screen until the Owner leaves it.
  #newKey: string | undefined;
  // The restore being prepared: the backups at the destination, the one
  // picked, and the key typed (kept only in this page's memory).
  #available: readonly { id: string }[] | undefined;
  #poll: ReturnType<typeof setTimeout> | undefined;
  // The place last asked for, kept on the form when it was refused.
  #asked: { where: string; target: string } | undefined;
  // The destination picked in the form, so its label and example follow it.
  #choice: string | undefined;
  // Issue #400: "Restore over this workspace" pressed, waiting for the
  // Owner to confirm (the backup and key kept in this page's memory only).
  #confirmOver: { backupId: string; key: string } | undefined;
  // A restore refused because an earlier restore over this workspace did not
  // finish: kept so the Owner can choose to restore anyway.
  #anyway: { backupId: string; key: string; over: boolean } | undefined;

  constructor(o: BackupsOptions) {
    this.#o = o;
  }

  // Issue #425: the vault key taken over that the Owner asked to remove,
  // with the kernel's warning, until they confirm or cancel.
  #removing: { check: string; warning: string } | undefined;
  // Counts the times the Owner left this page: a key that arrives after they
  // left is dropped, never shown on a later visit (as MCP tokens, issue #33).
  #visit = 0;

  leave(route: string): void {
    if (route === "backups") return;
    this.#visit++;
    this.#status = undefined;
    this.#newKey = undefined;
    this.#available = undefined;
    this.#asked = undefined;
    this.#choice = undefined;
    this.#confirmOver = undefined;
    this.#anyway = undefined;
    this.#removing = undefined;
    this.#folds.clear();
    if (this.#poll) clearTimeout(this.#poll);
    this.#poll = undefined;
  }

  async render(me: WorkspaceUser): Promise<VNode> {
    if (me.role !== "owner") return h("section", { class: "account" }, h("h1", {}, "Backups"), h("p", { class: "muted" }, "Only an Owner can see and change backups."));
    let v: BackupOverview;
    try {
      v = await this.#o.client.getBackups();
    } catch (err) {
      return h("section", { class: "account" }, h("h1", {}, "Backups"), errorBox("Could not load the backups.", errorMessages(err)));
    }
    this.#watch(v);
    const on = v.key.set && v.destination?.state === "active" && v.schedule.enabled;
    const last = v.runs[0];
    // A run that goes, went wrong or was not a plain backup says something
    // the person came for.
    const told = last !== undefined && (last.kind !== "backup" || last.state !== "done" || last.report?.ok === false || last.report?.restoreRefused !== undefined);
    return screen("backups", { class: "account", id: "backups" }, {
      title: h("h1", {}, "Backups"),
      intro: h("p", { class: "muted" }, on ? "A copy of everything here, kept somewhere else. Only your key opens it. Connected keys and passwords are never in it: after a restore you set those up again." : "Keep a copy of everything here somewhere else, that only your key opens. Connected keys and passwords are never in it. Three steps, once."),
      _status: this.#statusAt(undefined),
      health: on || v.lastGood || v.missedAt || v.selfCheck || v.runs.some((r) => r.kind === "backup" && r.state === "failed") ? this.#health(v) : null,
      now: on ? this.#now(v) : null,
      key: this.#key(v, on ? "Key" : "1. Save your key"),
      place: this.#destination(v, on ? "Place" : "2. Pick a place"),
      schedule: this.#schedule(v, on ? "Schedule" : "3. Turn it on", on),
      history: this.#folds.node("backup-history", told ? "Recent runs and history" : "History", [this.#runs(v), this.#kept(v), this.#changes(v)], { open: told }),
      restore: this.#folds.node("backup-restore-fold", "Restore a backup", this.#restore(v), { open: this.#confirmOver !== undefined || this.#anyway !== undefined }),
      keys: this.#vaultKeys(v),
    });
  }

  #statusAt(at: Status["at"]): VNode | null {
    const s = this.#status;
    if (!s || s.at !== at) return null;
    const id = at ? `backup-status-${at}` : "backup-status";
    if (s.kind === "ok") return h("div", { class: "notice ok", role: "status", id }, s.messages.join(" "));
    if (s.kind === "note") return h("div", { class: "notice warn", role: "status", id }, s.messages.join(" "));
    return h("div", { id }, errorBox(s.heading ?? "That did not work.", s.messages));
  }

  // While a run is going, look again every few seconds.
  #watch(v: BackupOverview): void {
    if (this.#poll) clearTimeout(this.#poll);
    this.#poll = v.runs.some((r) => r.state === "running") ? setTimeout(() => this.#o.onChange(), POLL_MS) : undefined;
  }

  #when(at: string | null | undefined): VNode | string {
    return at ? h("time", { datetime: at }, formatValue(at, "datetime", this.#o.format)) : "never";
  }

  #health(v: BackupOverview): VNode {
    const tried = v.runs.find((r) => r.kind === "backup" && r.state !== "running");
    const failed = tried?.state === "failed" ? tried : undefined;
    return h(
      "dl",
      { class: "meta", id: "backup-health" },
      h("dt", {}, "Last backup"),
      h("dd", { id: "backup-last-good" }, v.lastGood ? [this.#when(v.lastGood.finishedAt), ` (${size(v.lastGood.bytes)})`] : "None yet"),
      failed ? [h("dt", {}, "Last try"), h("dd", { id: "backup-last-failed", class: "warn" }, "Failed ", this.#when(failed.finishedAt ?? failed.startedAt), ". History below says why.")] : null,
      v.missedAt ? [h("dt", {}, "Missed"), h("dd", { id: "backup-missed", class: "warn" }, "A backup did not run at ", this.#when(v.missedAt), ". The next one runs on schedule, or press Back up now.")] : null,
      v.selfCheck
        ? [h("dt", {}, "Monthly check"), h("dd", { id: "backup-self-check", class: v.selfCheck.ok ? null : "warn" }, v.selfCheck.ok ? "Passed " : "Failed ", this.#when(v.selfCheck.at), v.selfCheck.ok ? null : [": ", reveal(v.selfCheck.message, { newlines: false })])]
        : null,
    );
  }

  #key(v: BackupOverview, title: string): VNode {
    const replace = v.key.set && v.key.canSign === false;
    return h(
      "section",
      { id: "backup-key", class: "card step" },
      h("h2", {}, title),
      this.#newKey
        ? h(
            "div",
            { class: "notice warn", role: "alert", id: "backup-new-key" },
            h("p", {}, h("strong", {}, "Copy your key now. It is shown this once.")),
            h("p", {}, h("code", { id: "backup-key-value" }, this.#newKey)),
            h("p", {}, LOST_KEY),
          )
        : null,
      v.key.set && v.key.canSign === false
        ? h("div", { class: "notice warn", role: "alert", id: "backup-key-cannot-sign" }, h("p", {}, h("strong", {}, "Replace the backup key. "), "Backups cannot be signed with this key: it was made before backups were signed, or this deploy's VAULT_KEY was changed since. No backup runs until the key is replaced. Backups made with it before still need it."))
        : null,
      v.key.set ? h("p", { class: "muted" }, "Made ", this.#when(v.key.createdAt), ".") : h("p", {}, LOST_KEY),
      v.key.set && !replace ? this.#folds.node("backup-key-fold", "Replace the key", this.#keyForm(true)) : this.#keyForm(v.key.set),
    );
  }

  #keyForm(replace: boolean): VNode {
    return hOn(
      "form",
      { class: "form", id: "form-backup-key" },
      { submit: () => this.createKey(replace) },
      replace ? h("p", { class: "muted" }, "Backups made before still need the old key.") : null,
      h("button", { type: "submit", class: replace ? "" : "primary" }, replace ? "Make a new key" : "Make my key"),
    );
  }

  #destination(v: BackupOverview, title: string): VNode {
    const d = v.destination;
    const n = v.next ?? null;
    const asked = this.#asked;
    const values = [...(v.available.r2 ? ["r2"] : []), ...v.available.plugins.map((p) => `plugin:${p.name}`)];
    const placeOf = (p: { kind: "r2" | "plugin"; plugin: string | null }) => (p.kind === "r2" ? "r2" : `plugin:${p.plugin}`);
    const pick = [asked?.where, this.#choice, n ? placeOf(n) : undefined, d ? placeOf(d) : undefined].find((x) => x !== undefined && values.includes(x));
    const chosen = pick ?? values[0];
    const plugin = v.available.plugins.find((p) => `plugin:${p.name}` === chosen);
    const options = [
      ...(v.available.r2 ? [h("option", { value: "r2", selected: chosen === "r2" }, "This app's own storage")] : []),
      ...v.available.plugins.map((p) => h("option", { value: `plugin:${p.name}`, selected: chosen === `plugin:${p.name}` }, p.displayName)),
    ];
    // Issue #366: a folder is the default only for this deploy's own
    // storage; a plugin names its own place (manifest backup.placeLabel and
    // placeExample).
    const same = (p: { kind: "r2" | "plugin"; plugin: string | null } | null) => p !== null && placeOf(p) === chosen;
    const target = asked?.target ?? (same(n) ? n!.target : same(d) ? d!.target : chosen === "r2" ? "backups" : "");
    const label = chosen === "r2" ? "Folder" : (plugin?.placeLabel ?? "Where in it");
    const example = chosen === "r2" ? "backups" : plugin?.placeExample ?? null;
    const hint =
      chosen === "r2"
        ? "A folder name."
        : example
          ? null
          : "Its own page, under Plugins, says what to type.";
    // By the name people know it by.
    const where = (p: { kind: "r2" | "plugin"; plugin: string | null; target: string }) => placeWords({ ...p, plugin: v.available.plugins.find((x) => x.name === p.plugin)?.displayName ?? p.plugin });
    const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
    const ended = n ? nextEnded(n) : null;
    const waiting = n && !ended;
    const open = h("a", { href: "#/approvals", id: "backup-destination-open" }, "open it in Approvals");
    const form = options.length
      ? hOn(
            "form",
            { class: "form", id: "form-backup-destination" },
            { submit: (f) => this.requestDestination(f) },
            h(
              "div",
              { class: "field" },
              h("label", { for: "f-backup-where" }, "Where"),
              hOn(
                "select",
                { id: "f-backup-where", name: "where" },
                {
                  input: (value) => {
                    this.#choice = value;
                    this.#asked = undefined;
                    this.#o.onChange();
                  },
                },
                options,
              ),
            ),
            h(
              "div",
              { class: "field" },
              h("label", { for: "f-backup-target" }, label),
              h("input", { id: "f-backup-target", name: "target", required: true, value: target, ...(example ? { placeholder: example } : {}) }),
              hint ? h("small", { class: "muted", id: "f-backup-target-hint" }, hint) : null,
            ),
            h("p", { class: "muted small" }, "It gets only locked files it cannot read. An Owner approves the place once."),
            h("button", { type: "submit", class: "primary" }, "Ask for approval"),
          )
      : h("p", { class: "muted" }, "Nothing can keep backups yet. Install a backup plugin from the ", h("a", { href: "#/catalog" }, "Catalog"), ", such as Google Drive.");
    return h(
      "section",
      { id: "backup-destination", class: "card step" },
      h("h2", {}, title),
      d?.state === "active"
        ? h(
            "p",
            { id: "backup-destination-now" },
            `Backing up to ${where(d)}, approved `,
            this.#when(d.approvedAt),
            ".",
            waiting ? [` Waiting for an Owner's sign-off to switch to ${where(n)}: `, open, "."] : null,
          )
        : waiting
          ? h("p", { id: "backup-destination-now" }, `${cap(where(n))}. Waiting for an Owner's sign-off: `, open, ".")
          : d
            ? h("p", { id: "backup-destination-now" }, `${cap(where(d))}. Its approval ended (the plugin changed or was removed); ask again.`)
            : h("p", { class: "muted", id: "backup-destination-now" }, "A plugin keeps them for you, such as your Google Drive."),
      n && ended ? h("p", { class: "notice warn", role: "status", id: "backup-destination-ended" }, `The place asked for, ${where(n)}, ${ended}.`) : null,
      this.#statusAt("destination"),
      d?.state === "active" || waiting ? this.#folds.node("backup-destination-fold", "Keep them somewhere else", form, { open: asked !== undefined }) : form,
    );
  }

  #schedule(v: BackupOverview, title: string, on: boolean): VNode {
    const s = v.schedule;
    const ready = v.key.set && v.destination?.state === "active";
    return h(
      "section",
      { id: "backup-schedule", class: "card step" },
      h("h2", {}, title),
      h("p", { class: s.enabled ? null : "muted", id: "backup-schedule-now" }, s.enabled ? `${everyWords(s)}${v.includeFiles === false ? ", without files" : ""}.` : ready ? "Every night, with your files. Old backups are cleared out for you." : "After the first two steps."),
      s.enabled ? null : hOn("form", { class: "form", id: "form-backup-on" }, { submit: () => this.turnOn(v) }, h("button", { type: "submit", class: "primary", disabled: !ready }, "Back up every night")),
      ready && !on ? this.#now(v) : null,
      this.#folds.node("backup-schedule-fold", "Choose when, and how many to keep", this.#scheduleForm(v)),
    );
  }

  // Everything the kernel takes, with the values in use.
  #scheduleForm(v: BackupOverview): VNode {
    const s = v.schedule;
    const r = v.retention;
    const num = (name: string, label: string, value: number) => h("div", { class: "field" }, h("label", { for: `f-${name}` }, label), h("input", { id: `f-${name}`, name, type: "number", min: "0", max: "1000", step: "1", required: true, value: String(value) }));
    return hOn(
      "form",
      { class: "form", id: "form-backup-schedule" },
      { submit: (f) => this.saveSchedule(f) },
      h("div", { class: "field check" }, h("input", { id: "f-backup-enabled", name: "enabled", type: "checkbox", checked: s.enabled }), h("label", { for: "f-backup-enabled" }, "Back up on a schedule")),
      h("div", { class: "field check" }, h("input", { id: "f-backup-files", name: "includeFiles", type: "checkbox", checked: v.includeFiles !== false }), h("label", { for: "f-backup-files" }, "Include files"), h("small", { class: "muted" }, "Images and PDFs. They take the most space.")),
      h(
        "div",
        { class: "field" },
        h("label", { for: "f-backup-frequency" }, "How often"),
        h(
          "select",
          { id: "f-backup-frequency", name: "frequency" },
          (["daily", "weekly", "monthly"] as const).map((f) => h("option", { value: f, selected: s.frequency === f }, { daily: "Every night", weekly: "Every week", monthly: "Every month" }[f])),
        ),
      ),
      // Both are here and the stylesheet shows the one that fits how often:
      // drawing the form again would undo what was changed and not saved.
      h("div", { class: "field when-weekly" }, h("label", { for: "f-backup-weekday" }, "Day"), h("select", { id: "f-backup-weekday", name: "weekday" }, DAYS.map((d, i) => h("option", { value: String(i), selected: (s.frequency === "weekly" ? s.day : 1) === i }, d)))),
      h("div", { class: "field when-monthly" }, h("label", { for: "f-backup-monthday" }, "Day of the month"), h("select", { id: "f-backup-monthday", name: "monthday" }, Array.from({ length: 28 }, (_, i) => h("option", { value: String(i + 1), selected: (s.frequency === "monthly" ? s.day : 1) === i + 1 }, String(i + 1))))),
      h(
        "div",
        { class: "fields-row" },
        h("div", { class: "field" }, h("label", { for: "f-backup-time" }, "Time"), h("input", { id: "f-backup-time", name: "time", type: "time", required: true, value: s.time })),
        h("div", { class: "field" }, h("label", { for: "f-backup-zone" }, "Time zone"), h("input", { id: "f-backup-zone", name: "timeZone", required: true, value: s.enabled ? s.timeZone : hereZone(s.timeZone) })),
      ),
      h("h3", {}, "How many to keep"),
      h("p", { class: "muted small" }, "The newest one of each day, week, month and year. Older ones are deleted."),
      h("div", { class: "fields-row" }, num("keepDaily", "Days", r.daily), num("keepWeekly", "Weeks", r.weekly), num("keepMonthly", "Months", r.monthly), num("keepYearly", "Years", r.yearly)),
      h("button", { type: "submit", class: "primary" }, "Save"),
    );
  }

  #now(v: BackupOverview): VNode {
    return h(
      "div",
      {},
      hOn(
        "form",
        { class: "form", id: "form-backup-now" },
        { submit: () => this.backUpNow() },
        h("button", { type: "submit", disabled: v.runs.some((x) => x.state === "running") }, "Back up now"),
      ),
      this.#statusAt("now"),
    );
  }

  // Step three in one press: every night, in the person's own time zone.
  async turnOn(v: BackupOverview): Promise<void> {
    await this.#do(async () => {
      await this.#o.client.setBackupSettings({
        enabled: true,
        includeFiles: v.includeFiles !== false,
        frequency: "daily",
        day: v.schedule.day,
        time: v.schedule.time,
        timeZone: hereZone(v.schedule.timeZone),
        keepDaily: v.retention.daily,
        keepWeekly: v.retention.weekly,
        keepMonthly: v.retention.monthly,
        keepYearly: v.retention.yearly,
      });
      return "Backups are on.";
    });
  }

  #runs(v: BackupOverview): VNode {
    const state = (r: BackupRun) => (r.state === "running" ? `running (${r.stage})` : r.state === "done" ? (r.report?.ok === false ? "finished with problems" : "done") : "failed");
    const more = (r: BackupRun): Child[] => [
      r.kind !== "backup" && r.report ? this.#report(r) : null,
      // Issue #422: a safety backup whose restore did not start says why.
      r.kind === "backup" && r.report?.restoreRefused
        ? h("p", { class: "warn", id: `backup-run-refused-${r.id}` }, `The restore over this workspace did not start, and nothing was removed: ${reveal(r.report.restoreRefused, { newlines: false })}. Run a dry run of the backup again, then restore it.`)
        : null,
      r.kind === "restore" && r.state === "failed" && r.safetyBackup
        ? h(
            "p",
            { class: "warn", id: `backup-run-undo-${r.id}` },
            `This restore over the workspace did not finish. The workspace may be partly emptied or replaced, and withdrawals of consent and deletions on request made since the backup may not be applied again. The safety backup ${r.safetyBackup} holds it as it was: run a dry run of it, then Restore over this workspace with the same key. Until then no other backup can be restored.`,
          )
        : null,
      r.state === "running"
        ? hOn("form", { class: "form inline", id: `form-backup-stop-${r.id}` }, { submit: () => this.stop(r.id) }, h("button", { type: "submit" }, "Stop"), h("small", { class: "muted" }, "Ends it as failed; a backup's partial files are deleted."))
        : null,
    ];
    const runs = v.runs.slice(0, 10);
    return h(
      "section",
      { id: "backup-runs" },
      h("h3", {}, "Recent runs"),
      v.runs.length
        ? lines("backups", "history", runs.map((r) => ({ title: `${KIND_WORDS[r.kind] ?? r.kind} of ${r.backupId}`, text: [state(r), r.kind === "backup" && r.parts ? `, ${r.parts} parts, ${size(r.bytes)}` : "", r.error ? [": ", reveal(r.error, { newlines: false })] : ""], when: this.#when(r.startedAt), tone: r.state === "running" ? "wait" : r.state === "done" && r.report?.ok !== false ? "good" : "bad", id: `backup-run-${r.id}`, actions: more(r) })), h(
            "ul",
            {},
            runs.map((r) =>
              h(
                "li",
                { id: `backup-run-${r.id}` },
                `${KIND_WORDS[r.kind] ?? r.kind} of ${r.backupId}, `,
                this.#when(r.startedAt),
                `: ${state(r)}`,
                r.kind === "backup" && r.parts ? `, ${r.parts} parts, ${size(r.bytes)}` : "",
                r.error ? [": ", reveal(r.error, { newlines: false })] : "",
                more(r),
              ),
            ),
          ))
        : h("p", { class: "muted" }, "No runs yet."),
    );
  }

  #report(r: BackupRun): VNode {
    const rep = r.report!;
    return h(
      "div",
      { class: "card" },
      rep.checks ? h("ul", { class: "checks" }, rep.checks.map((c) => h("li", { class: c.ok ? "ok" : "warn" }, `${c.ok ? "Yes" : "No"}: ${c.detail}`))) : null,
      rep.counts ? h("p", { class: "muted" }, Object.entries(rep.counts).map(([k, n]) => `${k} ${n}`).join(", ")) : null,
      r.kind === "dryrun" && rep.kind
        ? h(
            "p",
            { class: "backup-restore-kind" },
            rep.kind === "empty"
              ? "Restore: into this workspace, which is empty."
              : `Restore over this workspace only. It replaces what is here now (${counted(rep.replaces)}) and keeps the do-not-contact list and suppressions (${counted(rep.keeps)}).`,
          )
        : null,
      r.kind === "dryrun" && rep.staysStopped && (rep.staysStopped.approvals || rep.staysStopped.pages)
        ? h("p", { class: "backup-stays-stopped" }, `Stays stopped, as stopped here after the backup was made: ${stoppedWords(rep.staysStopped)}.`)
        : null,
      r.kind === "dryrun" && rep.staysStopped?.capped ? h("p", { class: "notice warn backup-stopped-capped" }, cappedWords(rep.staysStopped.capped)) : null,
      r.kind === "restore" && rep.safetyBackup ? h("p", {}, `Restored over this workspace. The safety backup ${rep.safetyBackup} holds it as it was before; restore it with the same key to go back.`) : null,
      r.kind === "restore" && rep.stopped && (rep.stopped.approvals || rep.stopped.pages) ? h("p", { class: "backup-stays-stopped" }, `Kept stopped, as stopped here after the backup: ${stoppedWords(rep.stopped)}.`) : null,
      r.kind === "restore" && rep.stopped?.capped ? h("p", { class: "notice warn backup-stopped-capped" }, cappedWords(rep.stopped.capped)) : null,
      r.kind === "restore" && rep.leftOut && Object.keys({ ...rep.leftOut.orphans, ...rep.leftOut.repeats }).length
        ? h("p", { class: "muted" }, `Left out of the backup, as written while it was being made: ${Object.entries(rep.leftOut.orphans).map(([t, n]) => `${n} rows of ${t.replace(/_/g, " ")} whose record is not in it`).concat(Object.entries(rep.leftOut.repeats).map(([t, n]) => `${n} repeated rows of ${t.replace(/_/g, " ")}`)).join(", ")}.`)
        : null,
      r.kind === "restore" && rep.reapplied
        ? h("p", {}, `Applied again, as made here after the backup: ${rep.reapplied.withdrawals} withdrawals of consent and ${rep.reapplied.deletions} deletions on request${rep.reapplied.withoutContact ? ` (${rep.reapplied.withoutContact} withdrawals were for contacts not in the backup)` : ""}.`)
        : null,
      rep.differences?.length ? h("ul", {}, rep.differences.map((d) => h("li", { class: "warn" }, d))) : null,
      rep.recreate?.length ? [h("h3", {}, "Set up again"), h("ul", { id: "backup-recreate" }, rep.recreate.map((x) => h("li", {}, x)))] : null,
      rep.reinvite?.length
        ? [
            h("h3", {}, "People to invite"),
            h("p", { class: "muted" }, "A backup holds no passwords and no sign-in provider links, so each of them needs a new invite (Settings, Users), with password sign-in on or off."),
            h("ul", { id: "backup-reinvite" }, rep.reinvite.map((p) => h("li", {}, `${p.name} (${p.email}), ${p.role}`))),
          ]
        : null,
    );
  }

  #kept(v: BackupOverview): VNode {
    return h(
      "section",
      { id: "backup-list" },
      h("h3", {}, "Backups kept"),
      v.backups.length ? lines("backups", "history", v.backups.map((b) => ({ title: b.id, text: `${b.trigger}, ${b.parts} parts, ${size(b.bytes)}${b.verified === 1 ? ", checked" : ""}`, when: this.#when(b.created_at), tone: b.verified === 1 ? "good" : undefined })), h("ul", {}, v.backups.map((b) => h("li", {}, `${b.id}, `, this.#when(b.created_at), `, ${b.trigger}, ${b.parts} parts, ${size(b.bytes)}${b.verified === 1 ? ", checked" : ""}`)))) : h("p", { class: "muted" }, "None yet."),
    );
  }

  #restore(v: BackupOverview): VNode {
    const list = this.#available;
    const confirm = this.#confirmOver;
    const place = v.destination ? placeWords(v.destination) : "where backups are kept";
    return h(
      "section",
      { id: "backup-restore" },
      h(
        "p",
        {},
        "Pick a backup and enter its key. Start with Dry run: it changes nothing and says what would come back. A restore starts only after it passed.",
      ),
      h(
        "ul",
        { class: "muted" },
        h("li", {}, "Restore: into an empty app."),
        h("li", {}, "Restore over this workspace: replaces what is here. It makes a safety backup first, and keeps the list of people who must not be contacted."),
      ),
      v.destination?.state === "active"
        ? list === undefined
          ? hOn("form", { class: "form", id: "form-backup-list" }, { submit: () => this.loadAvailable() }, h("button", { type: "submit" }, "List the backups where they are kept"))
          : list.length === 0
            ? h("p", { class: "muted" }, "There are no backups there.")
            : this.#anyway
              ? h(
                  "div",
                  { class: "card", id: "backup-restore-anyway" },
                  h("h3", {}, `Restore ${this.#anyway.backupId} anyway?`),
                  h(
                    "p",
                    {},
                    "An earlier restore over this workspace did not finish, and its safety backup should be restored first (the message below names it). Restore anyway only if that safety backup cannot be restored any more (its parts are lost, or where it is kept is gone).",
                  ),
                  h(
                    "p",
                    { class: "warn" },
                    "Withdrawals of consent and deletions on request made since that earlier restore's backup may then be lost: people who unsubscribed could get marketing again, and people deleted on request could come back. This choice is recorded under Changes.",
                  ),
                  hOn("form", { class: "form inline", id: "form-backup-restore-anyway" }, { submit: () => this.restoreAnyway() }, h("button", { type: "submit" }, "Restore anyway")),
                  hOn("form", { class: "form inline", id: "form-backup-restore-anyway-cancel" }, { submit: () => this.cancelAnyway() }, h("button", { type: "submit" }, "Cancel")),
                )
              : confirm
              ? h(
                  "div",
                  { class: "card", id: "backup-restore-confirm" },
                  h("h3", {}, `Restore ${confirm.backupId} over this workspace?`),
                  h(
                    "p",
                    {},
                    `First a safety backup of everything in this workspace now is made at ${place}, sealed with the key you typed, and checked. Only then is this workspace emptied and backup ${confirm.backupId} restored into it. The do-not-contact list and suppressions here are kept, and withdrawals of consent and deletions on request made here after the backup are applied again. The safety backup is kept for at least 30 days, whatever the retention settings say; to go back, restore it with the same key.`,
                  ),
                  h("p", { class: "muted" }, "The accounts in the backup come back, and everyone but you needs a new invite to sign in. Leave the workspace alone until it finishes."),
                  hOn(
                    "form",
                    { class: "form inline", id: "form-backup-restore-over" },
                    { submit: () => this.restoreOver() },
                    h("button", { type: "submit" }, "Make the safety backup, then restore over this workspace"),
                  ),
                  hOn("form", { class: "form inline", id: "form-backup-restore-cancel" }, { submit: () => this.cancelOver() }, h("button", { type: "submit" }, "Cancel")),
                )
              : hOn(
                  "form",
                  { class: "form card", id: "form-backup-restore" },
                  { submit: (f) => this.restore(f) },
                  h("div", { class: "field" }, h("label", { for: "f-restore-id" }, "Backup"), h("select", { id: "f-restore-id", name: "backupId" }, list.map((b) => h("option", { value: b.id }, b.id)))),
                  h("div", { class: "field" }, h("label", { for: "f-restore-key" }, "Backup key"), h("input", { id: "f-restore-key", name: "key", type: "password", autocomplete: "off", required: true })),
                  h(
                    "div",
                    { class: "actions" },
                    h("button", { type: "submit", name: "action", value: "dryrun", id: "backup-restore-dryrun" }, "Dry run"),
                    h("button", { type: "submit", name: "action", value: "restore", id: "backup-restore-empty" }, "Restore"),
                    h("button", { type: "submit", name: "action", value: "over", id: "backup-restore-over" }, "Restore over this workspace"),
                  ),
                )
        : h("p", { class: "muted" }, "Pick the place where the backups are first."),
      this.#statusAt("restore"),
    );
  }

  #changes(v: BackupOverview): VNode {
    return h(
      "section",
      { id: "backup-changes" },
      h("h3", {}, "Changes"),
      v.changes.length ? lines("backups", "history", v.changes.map((c) => ({ title: reveal(c.what, { newlines: false }), when: this.#when(c.at) })), h("ul", {}, v.changes.map((c) => h("li", {}, this.#when(c.at), ": ", reveal(c.what, { newlines: false }))))) : h("p", { class: "muted" }, "No changes yet."),
    );
  }

  // ---------------------------------------------------------------- actions

  async #do(fn: () => Promise<string>, o: { at?: Status["at"]; heading?: string; nextStep?: readonly string[] } = {}): Promise<void> {
    try {
      this.#status = { kind: "ok", messages: [await fn()], at: o.at };
    } catch (err) {
      const next = err instanceof KernelApiError && (o.nextStep ?? []).includes(err.code);
      this.#status = { kind: next ? "note" : "error", messages: errorMessages(err), at: o.at, heading: o.heading };
    }
    this.#o.onChange();
  }

  // Issue #425: the vault keys this deploy took over from backups. Shown
  // only when there is one; each can be removed by an Owner after a warning.
  #vaultKeys(v: BackupOverview): VNode | null {
    const ring = v.vaultKeys;
    if (!ring || !ring.taken.length) return null;
    const r = this.#removing;
    // Only the keys that open are in use, and only they count toward the cap.
    const opening = ring.taken.filter((t) => t.opens).length;
    const closed = ring.taken.length - opening;
    return h(
      "section",
      { id: "backup-vault-keys" },
      h("h2", {}, "Vault keys taken over"),
      h("p", {}, `Restores from deploys with another VAULT_KEY kept these keys, so the do-not-contact list, suppressions and links in emails those deploys sent keep working. This deploy uses ${opening + 1} of at most ${ring.max} keys, its own included; a restore that would need more is refused.${closed ? ` ${closed === 1 ? "One more no longer opens" : `${closed} more no longer open`} (VAULT_KEY was changed since): not used and not counted; remove ${closed === 1 ? "it" : "them"} to tidy up.` : ""}`),
      this.#statusAt("vault-keys"),
      h(
        "ul",
        {},
        ...ring.taken.map((t) =>
          h(
            "li",
            {},
            h("code", {}, t.check.slice(0, 8)),
            ", taken over ",
            this.#when(t.addedAt),
            t.opens ? null : " (no longer opens: VAULT_KEY was changed since)",
            " ",
            r?.check === t.check
              ? null
              : hOn("button", { type: "button", id: `remove-key-${t.check}` }, { click: () => this.askRemoveKey(t.check) }, "Remove"),
          ),
        ),
      ),
      r
        ? h(
            "div",
            { class: "notice warn", role: "alert", id: "backup-remove-key" },
            h("p", {}, h("strong", {}, `Remove key ${r.check.slice(0, 8)}?`), " ", r.warning),
            hOn("button", { type: "button", class: "danger", id: "remove-key-now" }, { click: () => this.removeKey(r.check) }, "Remove the key"),
            " ",
            hOn("button", { type: "button", id: "remove-key-cancel" }, { click: () => ((this.#removing = undefined), this.#o.onChange()) }, "Cancel"),
          )
        : null,
    );
  }

  // The first ask gets the kernel's warning back (409 backup.confirm).
  async askRemoveKey(check: string): Promise<void> {
    try {
      await this.#o.client.removeVaultKey(check, false);
      this.#removing = undefined;
    } catch (err) {
      if (err instanceof KernelApiError && err.code === "backup.confirm") this.#removing = { check, warning: errorMessages(err).join(" ") };
      else this.#status = { kind: "error", messages: errorMessages(err), at: "vault-keys" };
    }
    this.#o.onChange();
  }

  async removeKey(check: string): Promise<void> {
    this.#removing = undefined;
    await this.#do(
      async () => {
        await this.#o.client.removeVaultKey(check, true);
        return `Key ${check.slice(0, 8)} was removed.`;
      },
      { at: "vault-keys" },
    );
  }

  async createKey(replace: boolean): Promise<void> {
    const visit = this.#visit;
    try {
      const { key } = await this.#o.client.createBackupKey(replace);
      if (visit !== this.#visit) return;
      this.#newKey = key;
      this.#status = { kind: "ok", messages: ["The key was created. Copy it now: it is not shown again."] };
    } catch (err) {
      if (visit !== this.#visit) return;
      this.#status = { kind: "error", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }

  async requestDestination(f: FormValues): Promise<void> {
    const where = String(f.where ?? "");
    const target = String(f.target ?? "").trim();
    this.#asked = { where, target };
    await this.#do(
      async () => {
        const input = where === "r2" ? { kind: "r2" as const, target } : { kind: "plugin" as const, plugin: where.replace(/^plugin:/, ""), target };
        await this.#o.client.requestBackupDestination(input);
        this.#asked = undefined;
        return "Asked. It waits in Approvals for an Owner's sign-off.";
      },
      { at: "destination", heading: "Nothing was asked for approval." },
    );
  }

  async saveSchedule(f: FormValues): Promise<void> {
    const n = (k: string) => Number(String(f[k] ?? "").trim());
    await this.#do(async () => {
      await this.#o.client.setBackupSettings({
        enabled: f.enabled === true,
        includeFiles: f.includeFiles === true,
        frequency: String(f.frequency) as "daily" | "weekly" | "monthly",
        day: f.frequency === "weekly" ? n("weekday") : f.frequency === "monthly" ? n("monthday") : 0,
        time: String(f.time ?? ""),
        timeZone: String(f.timeZone ?? "").trim(),
        keepDaily: n("keepDaily"),
        keepWeekly: n("keepWeekly"),
        keepMonthly: n("keepMonthly"),
        keepYearly: n("keepYearly"),
      });
      return "Saved.";
    });
  }

  async backUpNow(): Promise<void> {
    await this.#do(
      async () => {
        await this.#o.client.startBackup();
        return "The backup started. This page follows it.";
      },
      { at: "now", nextStep: NEXT_STEP_CODES },
    );
  }

  async stop(id: string): Promise<void> {
    await this.#do(async () => {
      await this.#o.client.stopBackupRun(id);
      return "Stopped.";
    });
  }

  async loadAvailable(): Promise<void> {
    await this.#do(async () => {
      this.#available = await this.#o.client.listBackupsAtDestination();
      return `${this.#available.length} backups found.`;
    }, { at: "restore" });
  }

  async restore(f: FormValues): Promise<void> {
    const backupId = String(f.backupId ?? "");
    const key = String(f.key ?? "").trim();
    this.#anyway = undefined;
    if (f.action === "over") {
      // Issue #400: nothing starts before the Owner confirms.
      this.#confirmOver = { backupId, key };
      this.#status = undefined;
      this.#o.onChange();
      return;
    }
    await this.#do(
      async () => {
        if (f.action === "restore") {
          await this.#start(backupId, key, false);
          return "The restore started. When it ends, everyone signs in again with the accounts in the backup.";
        }
        await this.#o.client.startBackupDryRun(backupId, key);
        return "The dry run started. Its result shows in the history.";
      },
      { at: "restore" },
    );
  }

  // A refusal to restore before an unfinished restore's safety backup offers
  // "Restore anyway" with what it may lose.
  async #start(backupId: string, key: string, over: boolean): Promise<{ runId: string; safetyBackupId?: string }> {
    try {
      return await this.#o.client.startRestore(backupId, key, over);
    } catch (err) {
      if (err instanceof KernelApiError && err.code === "backup.restore_safety_first") this.#anyway = { backupId, key, over };
      throw err;
    }
  }

  cancelAnyway(): void {
    this.#anyway = undefined;
    this.#status = undefined;
    this.#o.onChange();
  }

  async restoreAnyway(): Promise<void> {
    const a = this.#anyway;
    if (!a) return;
    this.#anyway = undefined;
    await this.#do(
      async () => {
        const r = await this.#o.client.startRestore(a.backupId, a.key, a.over, true);
        return a.over && r.safetyBackupId
          ? `Restoring anyway. The safety backup ${r.safetyBackupId} is being made first; then the restore over this workspace starts.`
          : "Restoring anyway. When it ends, everyone signs in again with the accounts in the backup.";
      },
      { at: "restore" },
    );
  }

  cancelOver(): void {
    this.#confirmOver = undefined;
    this.#o.onChange();
  }

  async restoreOver(): Promise<void> {
    const c = this.#confirmOver;
    if (!c) return;
    this.#confirmOver = undefined;
    await this.#do(
      async () => {
        const r = await this.#start(c.backupId, c.key, true);
        const safety = r.safetyBackupId ?? "the safety backup";
        return `The safety backup ${safety} is being made. Once it is made and checked, the restore over this workspace starts; this page follows both. To go back afterwards, restore ${safety} with the same key.`;
      },
      { at: "restore" },
    );
  }
}

// Where backups are kept, in plain words.
function placeWords(p: { kind: "r2" | "plugin"; plugin: string | null; target: string }): string {
  return p.kind === "r2" ? `this deploy's own backup storage, in the folder ${p.target}` : `plugin ${p.plugin ?? "?"}, at ${p.target}`;
}

// The person's own time zone when none was chosen yet (the kernel starts at
// UTC): the browser knows it, so it is not asked for.
function hereZone(set: string): string {
  return set === "UTC" ? (Intl.DateTimeFormat().resolvedOptions().timeZone ?? set) : set;
}

function everyWords(s: BackupOverview["schedule"]): string {
  const when = s.frequency === "daily" ? "Every day" : s.frequency === "weekly" ? `Every ${DAYS[s.day] ?? "week"}` : `On day ${s.day} of every month`;
  return `${when} at ${s.time} (${s.timeZone.replaceAll("_", " ")})`;
}

function counted(n: Readonly<Record<string, number>> | undefined): string {
  return Object.entries(n ?? {})
    .map(([k, v]) => `${k} ${v}`)
    .join(", ");
}

// Issue #366: what happened to a place asked for that was not switched to,
// or null while it waits or is being switched to.
function nextEnded(n: BackupNextPlace): string | null {
  switch (n.state) {
    case "rejected":
      return "was rejected; ask again";
    case "changes_requested":
      return "was sent back with changes asked for; ask again";
    case "withdrawn":
      return "was withdrawn; ask again";
    case "expired":
      return "expired before anyone signed it off; ask again";
    case "failed":
      return `was approved but could not be applied${n.reason ? ` (${n.reason.replace(/\.$/, "")})` : ""}; ask again`;
    default:
      return null;
  }
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// Issue #427: the send approvals and pages a restore over keeps stopped.
// Issue #433: what was stopped here is read up to a cap.
function cappedWords(c: NonNullable<BackupStopped["capped"]>): string {
  const what = [c.approvals ? "send approvals ended" : "", c.pages ? "pages taken down" : ""].filter(Boolean).join(" and ");
  return `Only the newest ${c.max.toLocaleString("en-US")} ${what} here after the backup were looked at, as there were more: older ones come back as the backup has them.`;
}
function stoppedWords(st: BackupStopped): string {
  const parts: string[] = [];
  if (st.approvals) parts.push(`${st.approvals} send ${st.approvals === 1 ? "approval" : "approvals"} (${st.approvalIds.join(", ")}${st.approvals > st.approvalIds.length ? ", ..." : ""}) come back withdrawn`);
  if (st.pages) parts.push(`${st.pages} ${st.pages === 1 ? "page" : "pages"} (${st.paths.join(", ")}${st.pages > st.paths.length ? ", ..." : ""}) stay down`);
  return parts.join("; ");
}
