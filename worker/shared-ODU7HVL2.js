import {
  AUTOMATION_BLANKS,
  CampaignInputError,
  CrmInputError,
  DAY_MS,
  FOOTER_LINK_STANDIN,
  KEEP_DATA_DAYS,
  MAX_WAIT_MS,
  NOT_INTERNATIONAL,
  NotifyInputError,
  PUBLISH_SCOPE,
  SegmentInputError,
  SegmentTooBroad,
  StoreFull,
  TemplateError,
  activeSuppression,
  affectedPages,
  appendHistory,
  automationDefinition,
  automationDefinitionJson,
  bad,
  channelChoice,
  checkEmailHtml,
  classify,
  consentFor,
  contactFieldProblem,
  cronMatches,
  database,
  daysToSend,
  defaultCountryCode,
  deletePluginEventsSecret,
  deleteSecret,
  deleteThing,
  effectiveScopes,
  emailFooter,
  emitCoreEvent,
  emitEvent,
  errorMessage,
  fallbackSubject,
  forgetChannelChoices,
  forgetKeptData,
  gatewayFetch,
  gatewayTimeoutMs,
  getContact,
  getEmailSender,
  getSegment,
  getThing,
  getUser,
  insertThing,
  installedPlugins,
  isPlainObject,
  isWaitTimeout,
  keptPluginData,
  listSecrets,
  listStatements,
  listUsers,
  livePages,
  loadEvent,
  marketingSmsProblem,
  noConsentText,
  normalizeAddress,
  noticeWithheld,
  notifyTeam,
  notifyUsers,
  pagePayload,
  parseDuration,
  phoneForms,
  pluginLog,
  pluginText,
  plugins,
  publishFromTicket,
  readCampaignMessage,
  readTemplateMessage,
  recordEcho,
  recordKeptData,
  renderEmailHtml,
  renderFor,
  renderTemplate,
  resolveAudience,
  resolveChannel,
  reveal,
  sha256,
  smsOptOutLine,
  subscribersOf,
  suppressedText,
  templateRefusal,
  testSleepMs,
  unpublishPage,
  unregister
} from "./shared-JWKZM4ET.js";

// worker/kernel/approvals.ts
import { DurableObject } from "cloudflare:workers";

// src/shell/digest.ts
function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    const s = JSON.stringify(value);
    if (s === void 0) throw new Error("canonicalJson: value is not JSON");
    return s;
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== void 0).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}
async function payloadDigest(payload) {
  const bytes = new TextEncoder().encode(canonicalJson(payload));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// worker/kernel/approval-view.ts
var shellLookups = () => ({ users: /* @__PURE__ */ new Map() });
async function pluginSummary(env, a, lookups) {
  lookups.plugins ??= installedPlugins(env);
  const entry = (await lookups.plugins).find((p) => p.name === a.plugin);
  if (entry) return { name: entry.name, displayName: entry.displayName, version: entry.version };
  const bundle = a.request.bundle;
  if (bundle?.["manifest.json"]) {
    try {
      const m = JSON.parse(bundle["manifest.json"]);
      return { name: a.plugin, displayName: m.displayName ?? a.plugin, version: m.version };
    } catch {
    }
  }
  return { name: a.plugin, displayName: a.plugin, version: "" };
}
async function personOf(env, userId, viewer, lookups) {
  let found = lookups.users.get(userId);
  if (!found) lookups.users.set(userId, found = getUser(env, userId));
  const u = await found;
  return { userId, email: u?.email ?? null, name: u?.name ?? null, role: u?.role ?? null, you: viewer?.id === userId, ...u?.disabled ? { disabled: true } : {} };
}
function pageSummary(a) {
  const page = a.request.page;
  return { kind: "page_publish_summary", url: page.url, path: page.path, title: page.title };
}
async function shellPeople(env, a, viewer, lookups) {
  return {
    plugin: await pluginSummary(env, a, lookups),
    requester: a.requestedBy ? await personOf(env, a.requestedBy.userId, viewer, lookups) : void 0,
    runner: a.runBy ? await personOf(env, a.runBy.userId, viewer, lookups) : void 0
  };
}

// worker/kernel/send-limits.ts
var SETTING_NAMES = ["campaignRecipients", "dailyMessages", "pendingPerPlugin"];
var DEFAULT_SENDING_SETTINGS = { campaignRecipients: 2e3, dailyMessages: 1e3, pendingPerPlugin: 50 };
var SETTING_MAX = { campaignRecipients: 1e6, dailyMessages: 1e6, pendingPerPlugin: 1e4 };
var SEND_SCOPES = ["notify.contact", "http.write"];
var SendingInputError = class extends Error {
};
var bad2 = (m) => {
  throw new SendingInputError(m);
};
var DAY_MS2 = 864e5;
var utcDay = (now) => Math.floor(now / DAY_MS2) * DAY_MS2;
var nextUtcDay = (now) => utcDay(now) + DAY_MS2;
async function sendingSettings(env) {
  const db = await database(env);
  const r = await db.prepare("SELECT campaign_recipients, daily_messages, pending_per_plugin, updated_at, updated_by FROM sending_settings WHERE id = 1").first();
  if (!r) return { ...DEFAULT_SENDING_SETTINGS, updatedAt: null, updatedBy: null };
  return { campaignRecipients: r.campaign_recipients, dailyMessages: r.daily_messages, pendingPerPlugin: r.pending_per_plugin, updatedAt: r.updated_at, updatedBy: r.updated_by };
}
async function limitChanges(env, limit = 20) {
  const db = await database(env);
  const rows = (await db.prepare("SELECT c.at, c.by, u.name AS by_name, c.setting, c.from_value, c.to_value FROM sending_limit_changes c LEFT JOIN users u ON u.id = c.by ORDER BY c.at DESC, c.id DESC LIMIT ?").bind(limit).all()).results;
  return rows.map((r) => ({ at: r.at, by: r.by, byName: r.by_name, setting: r.setting, from: r.from_value, to: r.to_value, raised: r.to_value > r.from_value }));
}
var whole = (v, name) => Number.isInteger(v) && v >= 1 && v <= SETTING_MAX[name] ? v : bad2(`${name} must be a whole number from 1 to ${SETTING_MAX[name].toLocaleString("en-US")}`);
async function setSendingSettings(env, input, userId) {
  if (typeof input !== "object" || input === null || Array.isArray(input)) bad2("settings must be an object");
  const i = input;
  for (const k of Object.keys(i)) if (!SETTING_NAMES.includes(k)) bad2(`unknown field ${k}`);
  const before = await sendingSettings(env);
  const next = { ...before };
  for (const n of SETTING_NAMES) if (i[n] !== void 0) next[n] = whole(i[n], n);
  const changed = SETTING_NAMES.filter((n) => next[n] !== before[n]);
  if (changed.length === 0) return { settings: before, changes: [] };
  const db = await database(env);
  const now = (/* @__PURE__ */ new Date()).toISOString();
  await db.batch([
    db.prepare(
      "INSERT INTO sending_settings (id, campaign_recipients, daily_messages, pending_per_plugin, updated_at, updated_by) VALUES (1, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET campaign_recipients = excluded.campaign_recipients, daily_messages = excluded.daily_messages, pending_per_plugin = excluded.pending_per_plugin, updated_at = excluded.updated_at, updated_by = excluded.updated_by"
    ).bind(next.campaignRecipients, next.dailyMessages, next.pendingPerPlugin, now, userId),
    ...changed.map((n) => db.prepare("INSERT INTO sending_limit_changes (id, at, by, setting, from_value, to_value) VALUES (?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), now, userId, n, before[n], next[n]))
  ]);
  for (const n of changed) if (next[n] > before[n]) console.log(`sending limit ${n} raised from ${before[n]} to ${next[n]} by ${userId}`);
  return {
    settings: { ...next, updatedAt: now, updatedBy: userId },
    changes: changed.map((n) => ({ at: now, by: userId, byName: null, setting: n, from: before[n], to: next[n], raised: next[n] > before[n] }))
  };
}
function campaignRefusal(settings, recipients) {
  if (!Number.isInteger(recipients) || recipients < 0) return "The number of recipients must be a whole number.";
  if (recipients <= settings.campaignRecipients) return null;
  return `This campaign has ${recipients.toLocaleString("en-US")} recipients, more than the ${settings.campaignRecipients.toLocaleString("en-US")} an Owner allows in one campaign. Nothing was created. Split it, or ask an Owner to raise the limit in Settings.`;
}
var pendingCapText = (plugin, cap) => `Plugin ${plugin} already has ${cap.toLocaleString("en-US")} send requests waiting for sign-off, the most an Owner allows for one plugin. Nothing was queued. Ask again once some are decided.`;
async function noticePendingCap(env, plugin, cap, now = Date.now()) {
  try {
    if (!await claimMarker(env, `notice:pending:${plugin}`, now)) return;
    await notifyTeam(env, "core", {
      title: `Plugin ${plugin} reached its waiting send limit`,
      body: `Plugin ${plugin} has ${cap.toLocaleString("en-US")} send requests waiting for sign-off, the most allowed for one plugin, so its new send requests are refused until some are decided. Open the approval inbox to decide them, or change the limit in Settings. You get this notice at most once a day per plugin.`
    });
  } catch (err) {
    console.error(`could not send the pending limit notice for ${plugin}: ${errorMessage(err)}`);
  }
}
async function claimMarker(env, key, now) {
  const db = await database(env);
  const day = utcDay(now);
  const r = await db.prepare("INSERT OR IGNORE INTO send_counters (key, day, n) VALUES (?, ?, 1)").bind(key, day).run();
  return r.meta.changes > 0;
}
var SendDeferred = class extends Error {
  until;
  limit;
  constructor(until, limit) {
    super(`the daily sending limit of ${limit} messages is reached; it waits until ${until}`);
    this.name = "SendDeferred";
    this.until = until;
    this.limit = limit;
  }
};
var deferredText = (until, limit) => `The daily sending limit (${limit.toLocaleString("en-US")} messages a day, UTC) was reached, so this approved message waits and goes out after ${until} (UTC).`;
var ALL_KEY = "sends:all";
function sendKeys(settings, channel) {
  const keys = [{ key: ALL_KEY, lim: settings.dailyMessages }];
  if (typeof channel.dailyLimit === "number" && channel.dailyLimit >= 0) keys.push({ key: `sends:channel:${channel.name}`, lim: channel.dailyLimit });
  return keys;
}
async function takeSendSlot(env, channel, now = Date.now()) {
  const settings = await sendingSettings(env);
  const keys = sendKeys(settings, channel);
  const db = await database(env);
  const day = utcDay(now);
  const inList = keys.map(() => "?").join(", ");
  const full = keys.map(() => "(key = ? AND n >= ?)").join(" OR ");
  const res = await db.batch([
    db.prepare(`INSERT OR IGNORE INTO send_counters (key, day, n) VALUES ${keys.map(() => "(?, ?, 0)").join(", ")}`).bind(...keys.flatMap((k) => [k.key, day])),
    db.prepare(`UPDATE send_counters SET n = n + 1 WHERE day = ? AND key IN (${inList}) AND NOT EXISTS (SELECT 1 FROM send_counters WHERE day = ? AND (${full})) RETURNING key`).bind(day, ...keys.map((k) => k.key), day, ...keys.flatMap((k) => [k.key, k.lim]))
  ]);
  if (res[1].results.length !== keys.length) {
    const limit = Math.min(...keys.map((k) => k.lim));
    await noticeDailyLimit(env, limit, now);
    throw new SendDeferred(new Date(nextUtcDay(now)).toISOString(), limit);
  }
  return {
    release: async () => {
      try {
        await db.prepare(`UPDATE send_counters SET n = n - 1 WHERE day = ? AND key IN (${inList}) AND n > 0`).bind(day, ...keys.map((k) => k.key)).run();
      } catch (err) {
        console.error(`could not give back a sending place: ${errorMessage(err)}`);
      }
    }
  };
}
async function sentToday(env, now = Date.now()) {
  const db = await database(env);
  const r = await db.prepare("SELECT n FROM send_counters WHERE key = ? AND day = ?").bind(ALL_KEY, utcDay(now)).first();
  return r?.n ?? 0;
}
async function noticeDailyLimit(env, limit, now) {
  try {
    if (!await claimMarker(env, "notice:daily-sends", now)) return;
    await notifyTeam(env, "core", {
      title: "Messages reached the daily sending limit",
      body: `Approved messages to contacts reached ${limit.toLocaleString("en-US")} today (UTC), the most this workspace sends in a day. Further approved messages are not lost: they wait and go out after midnight UTC, and each card says when. Change the limit in Settings. You get this notice at most once a day.`
    });
  } catch (err) {
    console.error(`could not send the daily sending limit notice: ${errorMessage(err)}`);
  }
}
async function purgeSendCounters(env, now = Date.now()) {
  const db = await database(env);
  return (await db.prepare("DELETE FROM send_counters WHERE day < ?").bind(utcDay(now)).run()).meta.changes;
}

// worker/kernel/gate.ts
var NO_SMS_BUSINESS = "The business name is not set yet, and every marketing text message ends with it in its opt-out line. An Owner sets it in Settings, Business.";
var say = (p, done) => `${p.reason} Nothing was ${done}.${p.then ? ` ${p.then}` : ""}`;
async function channelProblem(env, channel, purpose) {
  const db = await database(env);
  const business = await db.prepare("SELECT name, address FROM business_identity WHERE id = 1").first();
  if (channel === "email") {
    if (!business) return { code: "no-business", reason: "Every email carries the business name and address, and they are not set.", then: "An Owner sets them in Settings, Business." };
    if (!await getEmailSender(env)) {
      const carrier = await resolveChannel(env, "email");
      if (carrier.ok && carrier.channel.fromEmailSender) return { code: "no-sender", reason: "Every email is sent from your sender address, and it is not set.", then: "An Owner sets it in Settings, Business, under Email sender." };
    }
    return null;
  }
  if (purpose !== "marketing") return null;
  const stop = await marketingSmsProblem(env);
  if (stop) return { code: "sms-marketing", reason: stop.replace(/ Nothing was sent\.$/, "") };
  if (!business?.name) return { code: "no-business", reason: NO_SMS_BUSINESS };
  return null;
}

// worker/kernel/contact-fields.ts
var bad3 = (message) => {
  throw new CrmInputError(message);
};
var declaredFields = (m) => m?.contactFields ?? [];
function columns(decl, value) {
  if (decl.type === "number") return { text: null, num: value };
  if (decl.type === "boolean") return { text: null, num: value ? 1 : 0 };
  return { text: value, num: null };
}
function valueOf(decl, r) {
  if (!decl || decl.type !== r.type) return void 0;
  const v = decl.type === "number" ? r.num_value : decl.type === "boolean" ? r.num_value === null ? null : r.num_value !== 0 : r.text_value;
  return v !== null && contactFieldProblem(decl, v) === null ? v : void 0;
}
async function contactExists(env, contactId) {
  const db = await database(env);
  return await db.prepare("SELECT 1 FROM contacts WHERE id = ?").bind(contactId).first() !== null;
}
async function getOwnFields(env, manifest, contactId) {
  if (typeof contactId !== "string") return bad3("contactId must be a string");
  if (!await contactExists(env, contactId)) return null;
  return ownValues(env, manifest, contactId);
}
async function ownValues(env, manifest, contactId) {
  const db = await database(env);
  const decls = new Map(declaredFields(manifest).map((d) => [d.name, d]));
  const rows = (await db.prepare("SELECT * FROM contact_field_values WHERE contact_id = ? AND plugin = ? ORDER BY field").bind(contactId, manifest.name).all()).results;
  const out = {};
  for (const r of rows) {
    const v = valueOf(decls.get(r.field), r);
    if (v !== void 0) out[r.field] = v;
  }
  return out;
}
async function setOwnFields(env, manifest, contactId, values, cause = null) {
  if (typeof contactId !== "string") return bad3("contactId must be a string");
  if (!isPlainObject(values)) return bad3("values must be an object of field names to values");
  const decls = new Map(declaredFields(manifest).map((d) => [d.name, d]));
  const entries = Object.entries(values);
  if (entries.length === 0) return bad3("values names no field");
  for (const [name, v] of entries) {
    const decl = decls.get(name);
    if (!decl) bad3(`${name} is not one of the contact fields this plugin declares (${[...decls.keys()].join(", ") || "none"})`);
    if (v !== null) {
      const problem = contactFieldProblem(decl, v);
      if (problem) bad3(problem);
    }
  }
  if (!await contactExists(env, contactId)) return bad3(`contact ${contactId} does not exist`);
  const db = await database(env);
  const before = await ownValues(env, manifest, contactId);
  const changed = entries.filter(([name, v]) => v === null ? name in before : before[name] !== v).map(([name]) => name);
  if (changed.length === 0) return before;
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const stmts = changed.map((name) => {
    const v = values[name];
    if (v === null) return db.prepare("DELETE FROM contact_field_values WHERE contact_id = ? AND plugin = ? AND field = ?").bind(contactId, manifest.name, name);
    const decl = decls.get(name);
    const c = columns(decl, v);
    return db.prepare(
      "INSERT INTO contact_field_values (contact_id, plugin, field, type, text_value, num_value, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (contact_id, plugin, field) DO UPDATE SET type = excluded.type, text_value = excluded.text_value, num_value = excluded.num_value, updated_at = excluded.updated_at"
    ).bind(contactId, manifest.name, name, decl.type, c.text, c.num, now);
  });
  await db.batch([...stmts, db.prepare("UPDATE contacts SET updated_at = ? WHERE id = ?").bind(now, contactId)]);
  await emitCoreEvent(env, "crm.contact.updated", { contactId, by: manifest.name, fields: changed.map((n) => `${manifest.name}.${n}`) }, manifest.name, cause);
  return ownValues(env, manifest, contactId);
}
async function contactFieldsViews(env, contactIds) {
  const out = new Map(contactIds.map((id) => [id, []]));
  if (contactIds.length === 0) return out;
  const db = await database(env);
  const rows = [];
  for (let i = 0; i < contactIds.length; i += 90) {
    const ids = contactIds.slice(i, i + 90);
    rows.push(...(await db.prepare(`SELECT * FROM contact_field_values WHERE contact_id IN (${ids.map(() => "?").join(", ")})`).bind(...ids).all()).results);
  }
  if (rows.length === 0) return out;
  const installed = await installedPlugins(env);
  for (const id of contactIds) {
    const mine = rows.filter((r) => r.contact_id === id);
    for (const p of installed) {
      for (const decl of declaredFields(p.manifest)) {
        const r = mine.find((x) => x.plugin === p.name && x.field === decl.name);
        const v = r ? valueOf(decl, r) : void 0;
        if (r && v !== void 0) out.get(id).push({ plugin: p.name, displayName: p.displayName, name: decl.name, title: decl.title, type: decl.type, value: v, updatedAt: r.updated_at });
      }
    }
  }
  return out;
}
async function contactFieldsView(env, contactId) {
  return (await contactFieldsViews(env, [contactId])).get(contactId) ?? [];
}
var wrapFieldView = (f) => ({
  plugin: f.plugin,
  displayName: { kind: "untrusted_text", text: f.displayName, source: "plugin" },
  name: f.name,
  title: { kind: "untrusted_text", text: f.title, source: "plugin" },
  type: f.type,
  value: { kind: "untrusted_data", value: f.value, source: "plugin" },
  updatedAt: f.updatedAt
});
var fieldText = (v) => typeof v === "boolean" ? v ? "yes" : "no" : String(v);
async function templateFields(env, manifest, contactId) {
  const own = await ownValues(env, manifest, contactId);
  return Object.fromEntries(declaredFields(manifest).map((d) => [d.name, d.name in own ? fieldText(own[d.name]) : null]));
}
var clearLeftoverFields = (env, plugin) => deleteFieldValuesOf(env, plugin);
async function deleteFieldValuesOf(env, plugin) {
  const db = await database(env);
  const r = await db.prepare("DELETE FROM contact_field_values WHERE plugin = ?").bind(plugin).run();
  return r.meta.changes ?? 0;
}

// worker/kernel/notify.ts
function footerFor(business, marketing, subject) {
  return {
    business,
    text: business ? emailFooter(business, marketing, FOOTER_LINK_STANDIN) : "",
    fallbackSubject: business && subject === void 0 ? fallbackSubject(business) : null
  };
}
function smsFooterFor(business) {
  return { business, text: smsOptOutLine(business.name), fallbackSubject: null };
}
var BODY_MAX = 1e4;
var SMS_BODY_MAX = BODY_MAX;
async function businessForTemplate(env) {
  const db = await database(env);
  return db.prepare("SELECT name, address FROM business_identity WHERE id = 1").first();
}
function checkText(body, subject, channel) {
  if (typeof body !== "string" || body === "" || body.length > BODY_MAX) throw new NotifyInputError(`body must be 1 to ${BODY_MAX} characters`);
  if (subject !== void 0 && (typeof subject !== "string" || subject.length > 200)) throw new NotifyInputError("subject must be at most 200 characters");
  if (channel === "sms" && subject !== void 0) throw new NotifyInputError("an sms has no subject");
}
function templateOf(raw) {
  try {
    return readTemplateMessage(raw);
  } catch (err) {
    if (err instanceof TemplateError) throw new NotifyInputError(templateRefusal(err));
    throw err;
  }
}
async function messageText(env, raw, tpl, contactName, fields) {
  if (!tpl) return { text: { body: raw.body, ...raw.subject !== void 0 ? { subject: raw.subject } : {} } };
  try {
    const f = fields ? await fields() : void 0;
    const r = renderTemplate(tpl.template, { contact: { name: contactName }, business: await businessForTemplate(env), values: tpl.values, ...f ? { fields: f } : {} });
    return { text: { body: r.body, ...r.subject !== void 0 ? { subject: r.subject } : {} }, template: { ...tpl.template, vars: r.vars } };
  } catch (err) {
    if (err instanceof TemplateError) throw new NotifyInputError(templateRefusal(err));
    throw err;
  }
}
function messagePurpose(manifest, messageClass) {
  if (messageClass === void 0) return { kind: "marketing" };
  const c = (manifest?.transactionalMessages ?? []).find((x) => x.name === messageClass);
  return c ? { kind: "transactional", class: c.name, title: c.title, description: c.description } : null;
}
async function prepareContactMessage(env, input, manifest) {
  if (typeof input !== "object" || input === null) throw new NotifyInputError("message must be an object");
  const raw = input;
  for (const k of Object.keys(raw)) if (!["contactId", "channel", "subject", "body", "messageClass", "template", "values", "automation"].includes(k)) throw new NotifyInputError(`unknown field ${k}`);
  if (raw.automation !== void 0 && (typeof raw.automation !== "string" || !/^[a-z][a-zA-Z0-9]{0,47}$/.test(raw.automation))) throw new NotifyInputError("automation must be the name of one of the plugin's automations");
  const channel = raw.channel;
  if (typeof raw.contactId !== "string" || !["email", "sms"].includes(channel)) throw new NotifyInputError("a contact message needs contactId, channel (email or sms) and body (or a template)");
  const tpl = templateOf(raw);
  if (!tpl) {
    if (typeof raw.body !== "string") throw new NotifyInputError("a contact message needs contactId, channel (email or sms) and body (or a template)");
    checkText(raw.body, raw.subject, channel);
  }
  if (raw.messageClass !== void 0 && typeof raw.messageClass !== "string") throw new NotifyInputError("messageClass must be a string");
  const messageClass = raw.messageClass;
  const purpose = messagePurpose(manifest, messageClass);
  if (!purpose) throw new NotifyInputError(`messageClass ${messageClass} is not one of this plugin's transactionalMessages; leave it out for a marketing message`);
  const contact = await getContact(env, raw.contactId);
  if (!contact) throw new NotifyInputError(`contact ${raw.contactId} does not exist`);
  if (channel === "email" && !contact.email) throw new NotifyInputError("this contact has no email address");
  if (channel === "sms" && !contact.phone) throw new NotifyInputError("this contact has no phone number");
  if (channel === "sms" && normalizeAddress("sms", contact.phone, await defaultCountryCode(env)) === null) throw new NotifyInputError(`${NOT_INTERNATIONAL.replace(" Nothing was sent.", "")} Nothing was queued.`);
  const suppressed = await activeSuppression(env, channel, channel === "email" ? contact.email : contact.phone, purpose.kind);
  if (suppressed) throw new NotifyInputError(`${suppressedText(suppressed, channel)} Nothing was queued.`);
  const cp = await channelProblem(env, channel, purpose.kind);
  if (cp) throw new NotifyInputError(say(cp, "queued"));
  const smsBusiness = channel === "sms" && purpose.kind === "marketing" ? await businessForTemplate(env) : null;
  let consent = null;
  if (purpose.kind === "marketing") {
    const c = await consentFor(env, contact.id, channel);
    if (!c.valid) throw new NotifyInputError(`${noConsentText(c, channel)} Nothing was queued.`);
    consent = c;
  }
  const fields = manifest?.name && manifest.contactFields?.length ? () => templateFields(env, manifest, contact.id) : void 0;
  const { text, template } = await messageText(env, raw, tpl, contact.name?.text ?? null, fields);
  const exact = {
    contactId: raw.contactId,
    channel,
    body: text.body,
    ...text.subject !== void 0 ? { subject: text.subject } : {},
    ...messageClass !== void 0 ? { messageClass } : {}
  };
  const footer = channel === "email" ? footerFor(await businessForTemplate(env), purpose.kind === "marketing", text.subject) : smsBusiness ? smsFooterFor(smsBusiness) : void 0;
  if (footer && channel === "sms" && text.body.length + 1 + footer.text.length > BODY_MAX) {
    throw new NotifyInputError(`body must be at most ${BODY_MAX - 1 - footer.text.length} characters for a marketing text message, so the opt-out line (${footer.text.length} characters, on a line of its own) fits in ${BODY_MAX}`);
  }
  return { message: exact, recipient: { contactId: contact.id, name: contact.name?.text ?? null, email: contact.email, phone: contact.phone }, purpose, consent, ...template ? { template } : {}, ...footer ? { footer } : {} };
}
var BUSINESS_CHANGED_SMS_REASON = "The business name in Settings, Business changed after this text message was approved, and every marketing text message ends with it in its opt-out line, so what was approved is no longer what would go out. Nothing was sent. Ask for the message again, so the new line can be approved.";
var NO_SMS_LINE_REASON = "This marketing text message was approved without the opt-out line that every marketing text message ends with, so what was approved is not what would go out. Nothing was sent. Ask for the message again, so the line can be approved.";
var BUSINESS_CHANGED_REASON = "The business name or address in Settings, Business changed after this email was approved, and every email carries them at the bottom, so what was approved is no longer what would go out. Nothing was sent. Ask for the message again, so the new footer can be approved.";
async function deliverContactMessage(env, plugin, approvalId, stored, manifest, opts = {}) {
  const { message, recipient } = stored;
  const contact = await getContact(env, recipient.contactId);
  if (!contact) throw new Error("the contact no longer exists; nothing was sent");
  const to = message.channel === "email" ? recipient.email : recipient.phone;
  const now = message.channel === "email" ? contact.email : contact.phone;
  if (!to || to !== now) throw new Error(`the contact's ${message.channel === "email" ? "email address" : "phone number"} changed after this was approved; nothing was sent`);
  if (stored.footer) {
    const now2 = await businessForTemplate(env);
    const was = stored.footer.business;
    if (message.channel === "email" && (was?.name !== now2?.name || was?.address !== now2?.address)) {
      return { ok: false, error: "the business name or address changed after this was approved; nothing was sent", reason: BUSINESS_CHANGED_REASON };
    }
    if (message.channel === "sms" && (messagePurpose(manifest, message.messageClass)?.kind ?? "marketing") === "marketing" && was?.name !== now2?.name) {
      return { ok: false, error: "the business name changed after this was approved; nothing was sent", reason: BUSINESS_CHANGED_SMS_REASON };
    }
  }
  const purpose = messagePurpose(manifest, message.messageClass) ?? { kind: "marketing" };
  const suppressed = await activeSuppression(env, message.channel, to, purpose.kind);
  if (suppressed) return { ok: false, error: `the address is on the suppression list (${suppressed}); nothing was sent`, reason: `${suppressedText(suppressed, message.channel)} Nothing was sent.` };
  if (purpose.kind === "marketing") {
    const c = await consentFor(env, contact.id, message.channel);
    if (!c.valid) return { ok: false, error: `no consent for marketing ${message.channel} (${c.status}); nothing was sent`, reason: `${noConsentText(c, message.channel)} Nothing was sent.` };
  }
  let outgoing = message;
  if (message.channel === "sms" && purpose.kind === "marketing") {
    if (!stored.footer?.text) return { ok: false, error: "no opt-out line was approved with this marketing text message; nothing was sent", reason: NO_SMS_LINE_REASON };
    const cp = await channelProblem(env, "sms", "marketing");
    if (cp) return { ok: false, error: cp.code === "no-business" ? "the business name and address are not set; nothing was sent" : "the text message provider does not report STOP replies; nothing was sent", reason: say(cp, "sent") };
    outgoing = { ...message, body: `${message.body}
${stored.footer.text}` };
  }
  const resolved = await resolveChannel(env, message.channel);
  if (!resolved.ok) return { ok: false, error: resolved.error, reason: resolved.reason };
  const ch = resolved.channel;
  const slot = await takeSendSlot(env, ch);
  let sent;
  try {
    sent = await ch.send(to, outgoing, { approvalId, plugin, purpose: purpose.kind, ...stored.html !== void 0 && message.channel === "email" ? { html: stored.html } : {} });
  } catch (err) {
    await slot.release();
    throw err;
  }
  if (!sent.ok) {
    await slot.release();
    return { ok: false, error: sent.error, ...sent.reason ? { reason: sent.reason } : {} };
  }
  await appendHistory(env, "core", recipient.contactId, {
    kind: "message.sent",
    summary: opts.automation ? `Sent via ${ch.name} to ${to} by automation ${opts.automation} of plugin ${plugin}, approved in ${approvalId}` : opts.campaign ? `Sent via ${ch.name} to ${to} in campaign ${opts.campaign}, approved in ${approvalId}` : `Sent via ${ch.name} to ${to}, approved in ${approvalId}`,
    data: { channel: ch.name, plugin, approvalId, providerRef: sent.providerRef, ...opts.automation ? { automation: opts.automation } : {}, ...opts.campaign ? { campaign: opts.campaign } : {} }
  });
  return { ok: true, channel: ch.name, providerRef: sent.providerRef };
}

// worker/kernel/automation-rules.ts
var MAX_DAILY_CAP = 1e5;
var MAX_AUTOMATION_DAYS = 365;
var AutomationInputError = class extends Error {
};
function eventEntry(event) {
  const p = event.payload;
  const contactId = typeof p?.contactId === "string" ? p.contactId : typeof p?.value?.contactId === "string" ? p.value.contactId : void 0;
  return { kind: "event", name: event.type, ...contactId ? { contactId } : {}, ...typeof event.eventId === "string" && event.eventId ? { eventId: event.eventId } : {} };
}
function repeatReason(status, byEvent) {
  const how = status === "sending" ? "already started sending this message to this contact" : status === "not_sent" ? "already tried to send this message to this contact and it did not go" : status === "ticketed" ? "already turned this message into a ticket for its own sign-off" : "already sent this message to this contact";
  return byEvent ? `The event that started this run was delivered more than once. An earlier run it started ${how}, so it was not sent again.` : `This step of the run ${how}, so it was not sent again.`;
}
var triggerMatches = (declared, run) => {
  if (!run) return false;
  const d = declared;
  return d[run.kind] === run.name;
};
var stepsMatch = (d, run) => run.steps !== void 0 && JSON.stringify(run.steps) === JSON.stringify(d.steps);
var kernelBlanksOnly = (s) => !s.template || s.template.vars.every((v) => AUTOMATION_BLANKS.includes(v.name));
function matchMessage(declared, action, s) {
  const m = s.message;
  return declared.findIndex((d) => {
    if (d.action !== action || d.channel !== m.channel || d.messageClass !== m.messageClass) return false;
    if (d.template === void 0) return s.template === void 0 && d.body === m.body && d.subject === m.subject;
    return s.template !== void 0 && s.template.body === d.template.body && s.template.subject === d.template.subject && kernelBlanksOnly(s);
  });
}
function recipientProblem(run, contactId) {
  const bound = run.trigger?.contactId;
  return bound !== void 0 && bound !== contactId ? "It goes to a contact other than the one the event that started the run is about" : null;
}
function checkCap(v) {
  if (!Number.isInteger(v) || v < 1 || v > MAX_DAILY_CAP) throw new AutomationInputError(`dailyCap must be a whole number from 1 to ${MAX_DAILY_CAP.toLocaleString("en-US")}`);
  return v;
}
function checkEndsAt(v, now = Date.now()) {
  if (typeof v !== "string" || v.length > 40) throw new AutomationInputError("endsAt must be a date such as 2027-03-31 or an ISO date-time");
  const t = /^\d{4}-\d{2}-\d{2}$/.test(v) ? Date.parse(`${v}T23:59:59.999Z`) : Date.parse(v);
  if (!Number.isFinite(t)) throw new AutomationInputError("endsAt must be a date such as 2027-03-31 or an ISO date-time");
  if (t <= now) throw new AutomationInputError("endsAt must be in the future");
  if (t > now + MAX_AUTOMATION_DAYS * DAY_MS) throw new AutomationInputError(`endsAt must be at most ${MAX_AUTOMATION_DAYS} days from now`);
  return new Date(t).toISOString();
}

// worker/kernel/automations.ts
async function requestAutomation(env, plugin, name, input, by) {
  const installed = await plugins(env, plugin).installed();
  if (!installed) return { ok: false, status: 404, error: "plugin is not installed" };
  const manifest = JSON.parse(installed.bundle["manifest.json"]);
  const definition = automationDefinition(manifest, name);
  if (!definition) return { ok: false, status: 404, error: `plugin ${plugin} declares no automation ${name}` };
  let dailyCap;
  let endsAt;
  try {
    dailyCap = checkCap(input.dailyCap);
    endsAt = checkEndsAt(input.endsAt);
  } catch (err) {
    if (err instanceof AutomationInputError) return { ok: false, status: 400, error: err.message };
    throw err;
  }
  const queue = approvalQueue(env);
  if ((await queue.list({ plugin, state: "pending", limit: 500 })).some((a) => a.scope === AUTOMATION_SCOPE && a.request.automation === name)) {
    return { ok: false, status: 409, error: `turning on automation ${name} of ${plugin} is already waiting for sign-off` };
  }
  const request = { automation: name, definition, dailyCap, endsAt, pluginVersion: installed.version, displayName: manifest.displayName ?? plugin };
  const ticket = await queue.create({
    plugin,
    scope: AUTOMATION_SCOPE,
    title: `Turn on automation ${name} of plugin ${plugin}`,
    request,
    ...by.via === "mcp" ? { requestedBy: by.userId } : { runBy: by.userId }
  });
  return { ok: true, ticket };
}
async function activeRow(env, plugin, name) {
  const db = await database(env);
  return db.prepare("SELECT * FROM automations WHERE plugin = ? AND name = ? AND state IN ('active', 'paused') ORDER BY approved_at DESC LIMIT 1").bind(plugin, name).first();
}
async function automationPayload(env, a) {
  const req = a.request;
  const d = req.definition;
  const base = {
    kind: "automation",
    automation: d.automation.name,
    title: d.automation.title,
    description: d.automation.description,
    workflow: d.automation.workflow,
    trigger: d.automation.trigger,
    steps: d.steps,
    messages: d.automation.messages,
    messageClasses: d.messageClasses,
    dailyCap: req.dailyCap,
    endsAt: req.endsAt,
    pluginVersion: req.pluginVersion
  };
  if (a.state !== "pending") return base;
  const manifest = await plugins(env, a.plugin).manifest();
  const now = manifest ? automationDefinition(manifest, req.automation) : null;
  const current = await activeRow(env, a.plugin, req.automation);
  return {
    ...base,
    sameAsInstalled: now !== null && automationDefinitionJson(now) === automationDefinitionJson(d),
    ...current ? { replaces: { approvalId: current.id, state: current.state, dailyCap: current.daily_cap, endsAt: current.ends_at } } : {}
  };
}
var failed = (reason) => ({ ok: false, error: reason, reason });
async function performAutomation(env, a) {
  const req = a.request;
  const manifest = await plugins(env, a.plugin).manifest();
  if (!manifest) return failed(`Plugin ${a.plugin} is not installed any more, so automation ${req.automation} was not turned on.`);
  const now = automationDefinition(manifest, req.automation);
  if (!now || automationDefinitionJson(now) !== automationDefinitionJson(req.definition)) {
    return failed(`Plugin ${a.plugin} was updated after this was asked for and automation ${req.automation} is not the one shown, so it was not turned on. Ask again to see the new version.`);
  }
  if (Date.parse(req.endsAt) <= Date.now()) return failed(`The end date passed before this was approved, so automation ${req.automation} was not turned on.`);
  const db = await database(env);
  const at = (/* @__PURE__ */ new Date()).toISOString();
  const by = a.decidedBy?.userId ?? "unknown";
  await db.batch([
    db.prepare("UPDATE automations SET state = 'stopped', changed_at = ?, changed_by = ?, reason = ? WHERE plugin = ? AND name = ? AND state IN ('active', 'paused')").bind(at, by, `Replaced by the approval ${a.approvalId}.`, a.plugin, req.automation),
    db.prepare("INSERT INTO automations (id, plugin, name, definition, daily_cap, ends_at, state, requested_by, approved_by, approved_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)").bind(a.approvalId, a.plugin, req.automation, automationDefinitionJson(req.definition), req.dailyCap, req.endsAt, a.runBy?.userId ?? a.requestedBy?.userId ?? null, by, at)
  ]);
  await log(env, a.plugin, "automation.on", `Automation ${req.automation} was turned on in sign-off ${a.approvalId}: at most ${req.dailyCap} messages a day until ${req.endsAt} (UTC).`, { approvalId: a.approvalId, automation: req.automation });
  return { ok: true, automation: req.automation, dailyCap: req.dailyCap, endsAt: req.endsAt };
}
async function log(env, plugin, kind, message, data) {
  try {
    await pluginLog(env, plugin, kind, message, data);
  } catch (err) {
    console.error(`could not write the automation log of ${plugin}: ${errorMessage(err)}`);
  }
}
async function listAutomations(env, plugin) {
  const manifest = await plugins(env, plugin).manifest();
  if (!manifest) return null;
  const pending = (await approvalQueue(env).list({ plugin, state: "pending", limit: 500 })).filter((a) => a.scope === AUTOMATION_SCOPE);
  const db = await database(env);
  const out = [];
  for (const a of manifest.automations ?? []) {
    const d = automationDefinition(manifest, a.name);
    const row = await activeRow(env, plugin, a.name);
    let current = null;
    if (row) {
      const same = row.definition === automationDefinitionJson(d);
      const sent = await db.prepare("SELECT COUNT(*) AS n FROM automation_sends WHERE automation_id = ? AND day = ? AND counted = 1").bind(row.id, utcDay(Date.now())).first();
      current = { approvalId: row.id, state: row.state, dailyCap: row.daily_cap, endsAt: row.ends_at, approvedBy: row.approved_by, approvedAt: row.approved_at, sentToday: sent?.n ?? 0, sameAsInstalled: same, covers: same && row.state === "active" && Date.parse(row.ends_at) > Date.now() };
    }
    out.push({ name: a.name, title: a.title, description: a.description, workflow: a.workflow, trigger: a.trigger, steps: d.steps, messages: a.messages, current, pendingApprovalId: pending.find((t) => t.request.automation === a.name)?.approvalId ?? null });
  }
  return out;
}
var CHANGE = {
  pause: { from: ["active"], to: "paused", verb: "paused" },
  resume: { from: ["paused"], to: "active", verb: "resumed" },
  stop: { from: ["active", "paused"], to: "stopped", verb: "stopped" }
};
async function changeAutomationState(env, approvalId, change, by) {
  const db = await database(env);
  const row = await db.prepare("SELECT * FROM automations WHERE id = ?").bind(approvalId).first();
  if (!row) return { ok: false, status: 404, error: "No such automation approval." };
  const c = CHANGE[change];
  if (!c.from.includes(row.state)) return { ok: false, status: 409, error: `This automation is ${row.state}, so it cannot be ${c.verb}.` };
  if (change === "resume") {
    const manifest = await plugins(env, row.plugin).manifest();
    const d = manifest ? automationDefinition(manifest, row.name) : null;
    if (!d || automationDefinitionJson(d) !== row.definition) return { ok: false, status: 409, error: "The plugin was updated and this automation changed since it was approved, so it needs a new approval." };
    if (Date.parse(row.ends_at) <= Date.now()) return { ok: false, status: 409, error: "Its end date has passed, so it needs a new approval." };
  }
  const at = (/* @__PURE__ */ new Date()).toISOString();
  const r = await db.prepare(`UPDATE automations SET state = ?, changed_at = ?, changed_by = ?, reason = NULL WHERE id = ? AND state IN (${c.from.map(() => "?").join(", ")})`).bind(c.to, at, by.userId, approvalId, ...c.from).run();
  if (r.meta.changes === 0) return { ok: false, status: 409, error: "This automation changed at the same time. Reload and try again." };
  await log(env, row.plugin, `automation.${change}`, `Automation ${row.name} (approval ${row.id}) was ${c.verb} by a workspace user.`, { approvalId: row.id, automation: row.name, by: by.userId });
  return { ok: true, state: c.to };
}
async function endAutomations(env, plugin, reason, names) {
  if (names && names.length === 0) return 0;
  const db = await database(env);
  const at = (/* @__PURE__ */ new Date()).toISOString();
  const r = await db.prepare(`UPDATE automations SET state = 'ended', changed_at = ?, changed_by = NULL, reason = ? WHERE plugin = ? AND state IN ('active', 'paused')${names ? ` AND name IN (${names.map(() => "?").join(", ")})` : ""}`).bind(at, reason, plugin, ...names ?? []).run();
  if (r.meta.changes > 0) await log(env, plugin, "automation.ended", `${r.meta.changes} automation approval${r.meta.changes === 1 ? "" : "s"} ended: ${reason}`, { names: names ?? null });
  return r.meta.changes;
}
async function endChangedAutomations(env, plugin) {
  const manifest = await plugins(env, plugin).manifest();
  const db = await database(env);
  const rows = (await db.prepare("SELECT * FROM automations WHERE plugin = ? AND state IN ('active', 'paused')").bind(plugin).all()).results;
  const changed = rows.filter((r) => {
    const d = manifest ? automationDefinition(manifest, r.name) : null;
    return !d || automationDefinitionJson(d) !== r.definition;
  });
  return endAutomations(env, plugin, "the plugin was updated and these automations changed, so each needs a new approval.", [...new Set(changed.map((r) => r.name))]);
}
async function coverage(env, plugin, manifest, name, stored, run) {
  const no = (reason) => ({ covered: false, reason });
  const d = manifest ? automationDefinition(manifest, name) : null;
  if (!d) return no(`The plugin declares no automation ${name}.`);
  if (!run || run.workflow !== d.automation.workflow) return no(`It was not sent from a step of workflow ${d.automation.workflow}, the workflow of automation ${name}.`);
  if (!triggerMatches(d.automation.trigger, run.trigger)) return no(`The run sending it was not started the way automation ${name} says it starts.`);
  if (!stepsMatch(d, run)) return no(`The run sending it was started with other steps or timing than automation ${name} was approved with (it began before an update, or before this version).`);
  if (!kernelBlanksOnly(stored)) return no(`It fills a blank of its template with text the plugin writes (values or contact fields), which automation ${name} never sends without a sign-off of its own.`);
  const messageIndex = matchMessage(d.automation.messages, run.action, stored);
  if (messageIndex < 0) return no(`Its text, template, subject, channel or class is not exactly one of the messages approved for this step of automation ${name}.`);
  const other = recipientProblem(run, stored.recipient.contactId);
  if (other) return no(`${other}, so automation ${name} does not cover it.`);
  const row = await activeRow(env, plugin, name);
  if (!row) return no(`Automation ${name} is not turned on.`);
  if (row.definition !== automationDefinitionJson(d)) return no(`Automation ${name} changed in an update since it was approved, so its approval no longer covers it.`);
  if (row.state === "paused") return no(`Automation ${name} is paused.`);
  if (Date.parse(row.ends_at) <= Date.now()) return no(`The end date of automation ${name} (${row.ends_at}) has passed.`);
  return { covered: true, row, messageIndex };
}
async function sendUnderAutomation(env, plugin, stored, cov, run, manifest) {
  const { row, messageIndex } = cov;
  const db = await database(env);
  const now = Date.now();
  const day = utcDay(now);
  const id = crypto.randomUUID();
  const contactId = stored.recipient.contactId;
  const eventId = run.trigger?.kind === "event" && run.trigger.eventId ? run.trigger.eventId : "";
  const out = (status, reason2) => ({ status, approvalId: row.id, automation: row.name, ...reason2 ? { reason: reason2 } : {} });
  const claim = await db.prepare(
    `INSERT OR IGNORE INTO automation_sends (id, automation_id, day, run_id, step, message, contact_id, counted, status, at, event_id)
       SELECT ?, ?, ?, ?, ?, ?, ?, 1, 'sending', ?, ? WHERE (SELECT COUNT(*) FROM automation_sends WHERE automation_id = ? AND day = ? AND counted = 1) < ?`
  ).bind(id, row.id, day, run.instanceId, run.step, messageIndex, contactId, new Date(now).toISOString(), eventId, row.id, day, row.daily_cap).run();
  if (claim.meta.changes === 0) {
    const was = await db.prepare("SELECT contact_id, status FROM automation_sends WHERE automation_id = ? AND run_id = ? AND step = ? AND message = ?").bind(row.id, run.instanceId, run.step, messageIndex).first();
    if (was && was.contact_id !== contactId) return { ticket: `Automation ${row.name} covers this message for one contact per run, and this step already used it for another contact, so this one needs its own sign-off.` };
    if (was && was.status !== "ticketed") return out("not_sent", repeatReason(was.status, false));
    if (was) return { ticket: `This message already needed its own sign-off when this step first ran, so it needs one again.` };
    if (eventId) {
      const dup = await db.prepare("SELECT status FROM automation_sends WHERE automation_id = ? AND message = ? AND contact_id = ? AND event_id = ?").bind(row.id, messageIndex, contactId, eventId).first();
      if (dup) return out("not_sent", repeatReason(dup.status, true));
    }
    return { ticket: `Automation ${row.name} reached its daily cap of ${row.daily_cap} messages (UTC day), so this message needs its own sign-off.` };
  }
  const settle = (status, counted) => db.prepare("UPDATE automation_sends SET status = ?, counted = ? WHERE id = ?").bind(status, counted, id).run();
  let res;
  try {
    res = await deliverContactMessage(env, plugin, row.id, stored, manifest, { automation: row.name });
  } catch (err) {
    if (err instanceof SendDeferred) {
      await settle("ticketed", 0);
      return { ticket: `The workspace's daily sending limit (${err.limit} messages a day, UTC) was reached, so this message needs its own sign-off; once approved it waits for the next day.` };
    }
    res = { ok: false, reason: `It was not sent: ${errorMessage(err)}.` };
  }
  if (res.ok) {
    await settle("sent", 1);
    await log(env, plugin, "automation.sent", `Automation ${row.name} sent message ${messageIndex + 1} (${stored.message.channel}) under sign-off ${row.id}.`, { approvalId: row.id, automation: row.name, instanceId: run.instanceId, step: run.step + 1, contactId });
    return out("sent");
  }
  await settle("not_sent", 0);
  const reason = typeof res.reason === "string" ? res.reason : "The channel did not send it.";
  await log(env, plugin, "automation.failed", `Automation ${row.name} did not send message ${messageIndex + 1} (${stored.message.channel}): ${reason}`, { approvalId: row.id, automation: row.name, instanceId: run.instanceId, step: run.step + 1, contactId });
  await noticeFailure(env, plugin, row, reason);
  return out("not_sent", reason);
}
async function noticeFailure(env, plugin, row, reason) {
  try {
    const db = await database(env);
    const title = `An automated message of plugin ${plugin} did not go through`;
    const since = new Date(Date.now() - FAILURE_NOTICE_QUIET_MS).toISOString();
    if (await db.prepare("SELECT 1 FROM notifications WHERE source = 'core' AND title = ? AND created_at > ? LIMIT 1").bind(title, since).first()) return;
    const owners = (await listUsers(env, { roles: ["owner"] })).filter((u) => u.active).map((u) => u.id);
    const approver = await getUser(env, row.approved_by);
    const to = [.../* @__PURE__ */ new Set([...owners, ...approver?.active ? [approver.id] : []])];
    await notifyUsers(env, "core", to, {
      title,
      body: `Automation ${row.name} (approved in sign-off ${row.id}) did not send a message: ${reason} Nothing will retry it. Further failures of the same plugin in the next 10 minutes are only in the plugin's log.`,
      link: null
    });
  } catch (err) {
    console.error(`could not notify about a failed automated message of ${plugin}: ${errorMessage(err)}`);
  }
}

// worker/kernel/campaigns.ts
var CAMPAIGN_NAME_MAX = 80;
var MAX_PENDING_CAMPAIGNS = 20;
var CARD_SAMPLES = 3;
var RECIPIENTS_PAGE = 100;
var CHUNK = 500;
async function createCampaign(env, input, by) {
  if (typeof input !== "object" || input === null || Array.isArray(input)) bad("A campaign is { name, segmentId, channel, subject?, body, openTracking? }.");
  for (const k of Object.keys(input)) if (!["name", "segmentId", "channel", "subject", "body", "openTracking"].includes(k)) bad(`Unknown field ${k}.`);
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name === "" || name.length > CAMPAIGN_NAME_MAX || /[\r\n]/.test(name)) bad(`name must be one line of 1 to ${CAMPAIGN_NAME_MAX} characters.`);
  const channel = input.channel;
  if (channel !== "email" && channel !== "sms") bad("channel must be email or sms.");
  const ch = channel;
  if (input.openTracking !== void 0 && typeof input.openTracking !== "boolean") bad("openTracking must be true or false.");
  const openTracking = input.openTracking === true;
  if (openTracking && ch !== "email") bad("Open tracking is for email only.");
  const template = readCampaignMessage(input, ch);
  const cp = await channelProblem(env, ch, "marketing");
  if (cp) throw new CampaignInputError(422, `campaign.${cp.code}`, say(cp, "created"));
  const segment = await getSegment(env, input.segmentId);
  if (!segment) throw new CampaignInputError(404, "segment.unknown", "No such segment.");
  let thing;
  try {
    thing = await insertThing(env, {
      kind: "campaign",
      owner: "core",
      name,
      data: { channel: ch, segment: segment.id, ...template.subject !== void 0 ? { subject: template.subject } : {}, body: template.body, openTracking },
      by: by.userId,
      links: [{ field: "segment", to: segment.id }]
    });
  } catch (err) {
    if (err instanceof StoreFull) throw new CampaignInputError(409, "store.full", "There is no room for another campaign in the store. Delete old campaigns first. Nothing was created.");
    throw err;
  }
  try {
    return await sendCampaign(env, thing.id, by);
  } catch (err) {
    await deleteThing(env, thing.id);
    throw err;
  }
}
async function sendCampaign(env, thingId, by) {
  const thing = await getThing(env, thingId, "campaign");
  if (!thing) throw new CampaignInputError(404, "campaign.unknown", "No campaign has that id.");
  const d = thing.data;
  const name = thing.name.slice(0, CAMPAIGN_NAME_MAX);
  const ch = d.channel;
  const openTracking = d.openTracking === true && ch === "email";
  let template;
  let html = null;
  let images = [];
  let bareHtml = null;
  let templateRef;
  if (typeof d.template === "string") {
    const t = await getThing(env, d.template, "template");
    if (!t) throw new CampaignInputError(422, "template.unknown", "The campaign's template no longer exists. Nothing was created.");
    if (ch === "sms" && t.data.subject !== void 0) bad("A text message has no subject; this template has one.");
    template = readCampaignMessage({ subject: t.data.subject, body: t.data.text }, ch);
    if (ch === "email" && typeof t.data.html === "string") {
      const checked = await checkEmailHtml(env, t.data.html);
      if (!checked.ok) throw new CampaignInputError(422, "template.invalid", `The template's HTML is refused: ${checked.problems.join(" ")} Nothing was created.`);
      html = checked.sent;
      images = checked.assets;
      bareHtml = checked.bare;
    }
    templateRef = { id: t.id, name: t.name, revision: t.revision };
  } else {
    template = readCampaignMessage({ subject: d.subject, body: d.body }, ch);
  }
  const cp = await channelProblem(env, ch, "marketing");
  if (cp) throw new CampaignInputError(422, `campaign.${cp.code}`, say(cp, "created"));
  const segment = await getSegment(env, d.segment);
  if (!segment) throw new CampaignInputError(404, "segment.unknown", "No such segment.");
  const db = await database(env);
  const pending = await db.prepare("SELECT COUNT(*) AS n FROM campaigns WHERE state = 'pending'").first();
  if ((pending?.n ?? 0) >= MAX_PENDING_CAMPAIGNS) throw new CampaignInputError(409, "campaign.too-many-waiting", `${MAX_PENDING_CAMPAIGNS} campaigns already wait for sign-off. Nothing was created. Decide some first.`);
  const going = await db.prepare("SELECT id FROM campaigns WHERE thing_id = ? AND state IN ('pending', 'sending')").bind(thing.id).first();
  if (going) throw new CampaignInputError(409, "campaign.state", "This campaign is already waiting for sign-off or sending. Nothing was created.");
  const business = await businessForTemplate(env);
  const smsLine = ch === "sms" && business ? smsFooterFor(business) : null;
  let audience;
  try {
    audience = await resolveAudience(env, segment.rule, ch);
  } catch (err) {
    if (err instanceof SegmentTooBroad) throw new CampaignInputError(422, "segment.too-broad", err.message);
    if (err instanceof SegmentInputError) throw new CampaignInputError(422, "segment.invalid", `The segment's rule cannot be used now: ${err.problems.join(" ")}`);
    throw err;
  }
  const frozen = [];
  let templateRefused = 0;
  let firstRefusal = null;
  for (let i = 0; i < audience.contactIds.length; i += CHUNK) {
    const part = audience.contactIds.slice(i, i + CHUNK);
    const rows = (await db.prepare("SELECT id, name, email, phone FROM contacts WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(part)).all()).results;
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const id of part) {
      const c = byId.get(id);
      const address = c ? ch === "email" ? c.email : c.phone : null;
      if (!c || !address) continue;
      try {
        const r = renderFor(template, c.name, business);
        if (html !== null) renderEmailHtml(html, c.name, business);
        if (smsLine && r.body.length + 1 + smsLine.text.length > SMS_BODY_MAX) {
          throw new TemplateError(`The message for this contact is longer than ${SMS_BODY_MAX - 1 - smsLine.text.length} characters, so the opt-out line (${smsLine.text.length} characters, on a line of its own) does not fit in ${SMS_BODY_MAX}.`);
        }
      } catch (err) {
        if (!(err instanceof TemplateError)) throw err;
        templateRefused++;
        firstRefusal ??= err.message;
        continue;
      }
      frozen.push({ i: id, a: address, n: c.name });
    }
  }
  if (frozen.length === 0) {
    throw new CampaignInputError(
      422,
      "campaign.empty",
      firstRefusal ? `Nobody in this segment can get this message: ${firstRefusal} Nothing was created.` : "Nobody in this segment may get a marketing message on this channel now (no address, no consent, or on the suppression or do-not-contact list). Nothing was created."
    );
  }
  const refusal = campaignRefusal(await sendingSettings(env), frozen.length);
  if (refusal) throw new CampaignInputError(422, "campaign.too-many", refusal);
  const campaignId = crypto.randomUUID();
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const statements = [
    db.prepare("INSERT INTO campaigns (id, thing_id, name, segment_id, channel, subject, body, html, open_tracking, state, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)").bind(campaignId, thing.id, name, segment.id, ch, template.subject ?? null, template.body, html, openTracking ? 1 : 0, by.userId, now)
  ];
  for (let i = 0; i < frozen.length; i += CHUNK) {
    statements.push(
      db.prepare("INSERT INTO campaign_recipients (campaign_id, contact_id, address, name, status) SELECT ?, json_extract(value, '$.i'), json_extract(value, '$.a'), json_extract(value, '$.n'), 'queued' FROM json_each(?)").bind(campaignId, JSON.stringify(frozen.slice(i, i + CHUNK)))
    );
  }
  await db.batch(statements);
  const mcpCounts = /* @__PURE__ */ new Map();
  for (const f of frozen) {
    const userId = audience.throughMcp.get(f.i);
    if (userId !== void 0) mcpCounts.set(userId, (mcpCounts.get(userId) ?? 0) + 1);
  }
  const consentThroughMcp = [...mcpCounts].map(([userId, recipients]) => ({ userId, recipients })).sort((a, b) => a.userId < b.userId ? -1 : 1);
  const request = {
    campaignId,
    name,
    channel: ch,
    template,
    ...html !== null ? { html } : {},
    ...images.length > 0 ? { images } : {},
    ...bareHtml !== null ? { bareHtml } : {},
    ...templateRef ? { templateRef } : {},
    thingId: thing.id,
    segment: { id: segment.id, name: segment.name, rule: audience.rule, description: audience.description },
    audience: { recipients: frozen.length, matched: audience.matched, excluded: audience.excluded, templateRefused, evaluatedAt: audience.evaluatedAt },
    business,
    footer: ch === "email" ? footerFor(business, true, template.subject) : smsLine,
    openTracking,
    ...consentThroughMcp.length > 0 ? { consentThroughMcp } : {}
  };
  let ticket;
  try {
    ticket = await approvalQueue(env).create({
      plugin: CORE_REQUESTER,
      scope: CAMPAIGN_SCOPE,
      title: `Send a campaign to ${frozen.length.toLocaleString("en-US")} contact${frozen.length === 1 ? "" : "s"}`,
      request,
      ...by.via === "mcp" ? { requestedBy: by.userId } : { runBy: by.userId }
    });
  } catch (err) {
    await db.batch([db.prepare("DELETE FROM campaign_recipients WHERE campaign_id = ?").bind(campaignId), db.prepare("DELETE FROM campaigns WHERE id = ?").bind(campaignId)]);
    throw err;
  }
  await db.prepare("UPDATE campaigns SET approval_id = ? WHERE id = ?").bind(ticket.approvalId, campaignId).run();
  return { campaignId, thingId: thing.id, ticket, recipients: frozen.length };
}
async function frozenRows(env, campaignId) {
  const db = await database(env);
  return (await db.prepare("SELECT contact_id, address, name FROM campaign_recipients WHERE campaign_id = ? ORDER BY contact_id").bind(campaignId).all()).results;
}
async function textOnly(env) {
  const choice = await channelChoice(env, "email");
  return choice ? { textOnlyBy: choice.plugin } : {};
}
async function campaignPayload(env, a) {
  const req = a.request;
  const rows = await frozenRows(env, req.campaignId);
  const settings = await sendingSettings(env);
  const samples = rows.slice(0, CARD_SAMPLES).map((r) => {
    let rendered = null;
    try {
      rendered = renderFor(req.template, r.name, req.business);
    } catch {
      rendered = null;
    }
    let html = null;
    let bareHtml = null;
    if (req.html !== void 0 && rendered) {
      try {
        html = renderEmailHtml(req.html, r.name, req.business);
        if (req.bareHtml !== void 0) bareHtml = renderEmailHtml(req.bareHtml, r.name, req.business);
      } catch {
        html = null;
        bareHtml = null;
      }
    }
    const message = rendered ? { ...rendered.subject !== void 0 ? { subject: rendered.subject } : {}, body: rendered.body, ...html !== null ? { html } : {}, ...html !== null && bareHtml !== null ? { bareHtml } : {} } : null;
    return { contactId: r.contact_id, name: r.name, address: r.address, message, vars: rendered?.vars ?? [] };
  });
  const throughMcp = await Promise.all((req.consentThroughMcp ?? []).map(async (r) => ({ userId: r.userId, name: (await getUser(env, r.userId))?.name ?? null, recipients: r.recipients })));
  return {
    kind: "campaign",
    campaignId: req.campaignId,
    name: req.name,
    channel: req.channel,
    purpose: { kind: "marketing" },
    template: req.template,
    // The card frames each sample's HTML from /api/approvals/<id>/email/<n>.
    ...req.html !== void 0 ? { html: req.html, approvalId: a.approvalId } : {},
    // A provider plugin sends the text version only (docs/store.md section 6).
    ...req.html !== void 0 && req.channel === "email" ? await textOnly(env) : {},
    ...req.templateRef ? { templateRef: req.templateRef } : {},
    segment: req.segment,
    audience: { ...req.audience, recipients: rows.length, frozen: req.audience.recipients, removed: req.audience.recipients - rows.length },
    recipientsDigest: await sha256(JSON.stringify(rows.map((r) => [r.contact_id, r.address, r.name]))),
    samples,
    business: req.business,
    ...req.footer ? { footer: req.footer } : {},
    openTracking: { on: req.openTracking, active: false },
    limits: { campaignRecipients: settings.campaignRecipients, refusal: campaignRefusal(settings, rows.length), dailyMessages: settings.dailyMessages, days: daysToSend(rows.length, settings.dailyMessages) },
    channelConnected: (await resolveChannel(env, req.channel)).ok,
    ...throughMcp.length > 0 ? { consentThroughMcp: throughMcp } : {}
  };
}
var failed2 = (reason) => ({ ok: false, error: reason, reason });
async function campaignRow(env, id) {
  const db = await database(env);
  return db.prepare("SELECT * FROM campaigns WHERE id = ?").bind(id).first();
}
async function performCampaign(env, a) {
  const req = a.request;
  const db = await database(env);
  const row = await campaignRow(env, req.campaignId);
  if (!row || row.state !== "pending") return failed2("This campaign is no longer waiting for sign-off, so nothing was sent.");
  const end = async (reason) => {
    await db.batch([
      db.prepare("UPDATE campaigns SET state = 'failed', reason = ?, finished_at = ? WHERE id = ? AND state = 'pending'").bind(reason, (/* @__PURE__ */ new Date()).toISOString(), row.id),
      db.prepare("DELETE FROM campaign_recipients WHERE campaign_id = ?").bind(row.id)
    ]);
    return failed2(reason);
  };
  const n = (await db.prepare("SELECT COUNT(*) AS n FROM campaign_recipients WHERE campaign_id = ?").bind(row.id).first())?.n ?? 0;
  if (n === 0) return end("Every recipient of this campaign was removed before it was approved, so nothing was sent.");
  const refusal = campaignRefusal(await sendingSettings(env), n);
  if (refusal) return end(refusal.replace("Nothing was created.", "Nothing was sent."));
  const cp = await channelProblem(env, row.channel, "marketing");
  if (cp) return end(say(cp, "sent"));
  const at = (/* @__PURE__ */ new Date()).toISOString();
  const [r] = await db.batch([
    db.prepare("UPDATE campaigns SET state = 'sending', approved_by = ?, approved_at = ? WHERE id = ? AND state = 'pending'").bind(a.decidedBy?.userId ?? null, at, row.id),
    // Its images go public now, with the bytes the approver saw, and stay
    // so: an email is read long after it is sent (public-site.ts).
    ...(req.images ?? []).map(
      (img) => db.prepare("INSERT OR IGNORE INTO email_assets (asset_id, sha256, campaign_id, published_at) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM campaigns WHERE id = ? AND state = 'sending' AND approved_at = ?)").bind(img.assetId, img.sha256, row.id, at, row.id, at)
    )
  ]);
  if ((r.meta.changes ?? 0) === 0) return failed2("This campaign is no longer waiting for sign-off, so nothing was sent.");
  return { ok: true, campaignId: row.id, recipients: n, note: "Sending started. Progress and results are on the campaign." };
}
var ENDED = { rejected: "rejected", changes_requested: "rejected", expired: "expired", withdrawn: "withdrawn" };
async function endCampaignTicket(env, a) {
  if (a.scope !== CAMPAIGN_SCOPE) return false;
  const to = ENDED[a.state];
  if (!to) return false;
  const id = a.request.campaignId;
  const db = await database(env);
  const [r] = await db.batch([
    db.prepare("UPDATE campaigns SET state = ?, finished_at = ? WHERE id = ? AND state = 'pending'").bind(to, (/* @__PURE__ */ new Date()).toISOString(), id),
    db.prepare("DELETE FROM campaign_recipients WHERE campaign_id = ? AND EXISTS (SELECT 1 FROM campaigns WHERE id = ? AND state = ?)").bind(id, id, to)
  ]);
  return (r.meta.changes ?? 0) > 0;
}
var CAMPAIGN_PER_RUN = 50;
var CAMPAIGN_RUN_MS = 5e4;
var STALE_MS = 15 * 6e4;
var RATE_WAIT_MS = 5 * 6e4;
var CAMPAIGN_STALE_REASON = "The run sending this message stopped before it finished, so it may have been sent. It is not sent again.";
var CAMPAIGN_STOPPED_REASON = "The campaign was stopped before this message went out.";
var CAMPAIGN_THREW_REASON = "The send of this message broke off before the kernel knew how it ended, so it may have been sent. It is not sent again.";
async function stopWith(env, campaignId, reason, by) {
  const db = await database(env);
  const at = (/* @__PURE__ */ new Date()).toISOString();
  const [r] = await db.batch([
    db.prepare("UPDATE campaigns SET state = 'stopped', reason = ?, stopped_by = ?, finished_at = ?, waiting_until = NULL WHERE id = ? AND state = 'sending'").bind(reason, by, at, campaignId),
    db.prepare("UPDATE campaign_recipients SET status = 'cancelled', reason = ?, at = ? WHERE campaign_id = ? AND status = 'queued' AND EXISTS (SELECT 1 FROM campaigns WHERE id = ? AND state = 'stopped')").bind(CAMPAIGN_STOPPED_REASON, at, campaignId, campaignId)
  ]);
  return (r.meta.changes ?? 0) > 0;
}
async function stopCampaign(env, id, by) {
  const row = await campaignRow(env, id);
  if (!row) return { ok: false, status: 404, error: "No such campaign." };
  if (row.state === "pending") return { ok: false, status: 409, error: "This campaign waits for sign-off; reject it in the approval inbox instead." };
  if (row.state !== "sending") return { ok: false, status: 409, error: `This campaign is ${row.state}, so it cannot be stopped.` };
  if (!await stopWith(env, id, "Stopped by a workspace user.", by.userId)) return { ok: false, status: 409, error: "This campaign changed at the same time. Reload and try again." };
  await finish(env, id);
  return { ok: true };
}
async function sendOne(env, c, req, r) {
  const db = await database(env);
  const settle = (status, reason2, providerRef = null) => db.prepare("UPDATE campaign_recipients SET status = ?, reason = ?, provider_ref = ?, lease = NULL, at = ? WHERE campaign_id = ? AND contact_id = ? AND status = 'sending'").bind(status, reason2, providerRef, (/* @__PURE__ */ new Date()).toISOString(), c.id, r.contact_id).run();
  const requeue = () => db.prepare("UPDATE campaign_recipients SET status = 'queued', lease = NULL WHERE campaign_id = ? AND contact_id = ? AND status = 'sending'").bind(c.id, r.contact_id).run();
  let text;
  let htmlBody = null;
  try {
    const x = renderFor(req.template, r.name, req.business);
    htmlBody = req.html !== void 0 ? renderEmailHtml(req.html, r.name, req.business) : null;
    text = { body: x.body, ...x.subject !== void 0 ? { subject: x.subject } : {} };
  } catch (err) {
    await settle("skipped", `The message could not be written for this contact: ${err instanceof Error ? err.message : "the template refused it"}`);
    return "next";
  }
  const stored = {
    message: { contactId: r.contact_id, channel: c.channel, ...text },
    recipient: { contactId: r.contact_id, name: r.name, email: c.channel === "email" ? r.address : null, phone: c.channel === "sms" ? r.address : null },
    purpose: { kind: "marketing" },
    consent: null,
    ...req.footer ? { footer: req.footer } : {},
    ...htmlBody !== null ? { html: htmlBody } : {}
  };
  let res;
  try {
    res = await deliverContactMessage(env, CORE_REQUESTER, c.approval_id ?? c.id, stored, null, { campaign: c.id });
  } catch (err) {
    if (err instanceof SendDeferred) {
      await requeue();
      await db.prepare("UPDATE campaigns SET waiting_until = ? WHERE id = ? AND state = 'sending'").bind(err.until, c.id).run();
      return "day-full";
    }
    const message = errorMessage(err);
    if (message.startsWith("the contact no longer exists") || / changed after this was approved/.test(message)) {
      await settle("skipped", `Not sent: ${message}.`);
      return "next";
    }
    console.error(`campaign ${c.id}: a send threw: ${message}`);
    await settle("unknown", CAMPAIGN_THREW_REASON);
    return "next";
  }
  if (res.ok) {
    await settle("sent", null, typeof res.providerRef === "string" ? res.providerRef : null);
    return "next";
  }
  const error = typeof res.error === "string" ? res.error : "";
  const reason = typeof res.reason === "string" ? res.reason : "The channel did not send it.";
  switch (classify(error)) {
    case "skip":
      await settle("skipped", reason);
      return "next";
    case "wait": {
      await requeue();
      const until = /E_DAILY_LIMIT_EXCEEDED/.test(error) ? new Date(nextUtcDay(Date.now())).toISOString() : new Date(Date.now() + RATE_WAIT_MS).toISOString();
      await db.prepare("UPDATE campaigns SET waiting_until = ? WHERE id = ? AND state = 'sending'").bind(until, c.id).run();
      return "campaign-waits";
    }
    case "unknown":
      await settle("unknown", reason);
      return "next";
    case "stop":
      await settle("cancelled", reason);
      await stopWith(env, c.id, reason, null);
      return "campaign-stopped";
    default:
      await settle("failed", reason);
      return "next";
  }
}
async function finish(env, id) {
  const db = await database(env);
  await db.prepare("UPDATE campaigns SET state = 'done', finished_at = ?, waiting_until = NULL WHERE id = ? AND state = 'sending' AND NOT EXISTS (SELECT 1 FROM campaign_recipients WHERE campaign_id = ? AND status IN ('queued', 'sending'))").bind((/* @__PURE__ */ new Date()).toISOString(), id, id).run();
  const c = await campaignRow(env, id);
  if (!c || c.state !== "done" && c.state !== "stopped") return;
  const counts = await recipientCounts(env, id);
  const systemStop = c.state === "stopped" && c.stopped_by === null;
  if (counts.failed + counts.unknown === 0 && !systemStop) return;
  const claim = await db.prepare("UPDATE campaigns SET failure_noticed = 1 WHERE id = ? AND failure_noticed = 0").bind(id).run();
  if ((claim.meta.changes ?? 0) === 0) return;
  await noticeFailure2(env, c, counts);
}
async function noticeFailure2(env, c, counts) {
  try {
    const owners = (await listUsers(env, { roles: ["owner"] })).filter((u) => u.active).map((u) => u.id);
    const extra = [];
    for (const id of [c.approved_by, c.created_by]) {
      if (!id) continue;
      const u = await getUser(env, id);
      if (u?.active) extra.push(u.id);
    }
    const n = (x) => x.toLocaleString("en-US");
    const stopped = c.state === "stopped" && c.stopped_by === null ? ` It stopped before the end: ${c.reason ?? "the channel refused it."}` : "";
    await notifyUsers(env, "core", [.../* @__PURE__ */ new Set([...owners, ...extra])], {
      title: "A campaign did not reach everyone",
      body: `Campaign ${c.id} (approved in sign-off ${c.approval_id ?? "unknown"}): ${n(counts.sent)} sent, ${n(counts.failed)} failed, ${n(counts.unknown)} may or may not have been sent, ${n(counts.skipped)} skipped (consent, suppression or a changed address), ${n(counts.cancelled)} not sent.${stopped} Nothing will retry them. The campaign lists each recipient's outcome.`,
      link: "#/campaigns"
    });
  } catch (err) {
    console.error(`could not send the failure notice of campaign ${c.id}: ${errorMessage(err)}`);
  }
}
async function sendCampaigns(env, o = {}) {
  const db = await database(env);
  const start = Date.now();
  const perRun = o.perRun ?? CAMPAIGN_PER_RUN;
  const budget = o.budgetMs ?? CAMPAIGN_RUN_MS;
  const staleRows = await db.prepare("UPDATE campaign_recipients SET status = 'unknown', reason = ?, lease = NULL, at = ? WHERE status = 'sending' AND lease <= ? RETURNING campaign_id").bind(CAMPAIGN_STALE_REASON, new Date(start).toISOString(), new Date(start - STALE_MS).toISOString()).all();
  for (const id of new Set(staleRows.results.map((r) => r.campaign_id))) await finish(env, id);
  const now = new Date(start).toISOString();
  const campaigns = (await db.prepare("SELECT * FROM campaigns WHERE state = 'sending' AND (waiting_until IS NULL OR waiting_until <= ?) ORDER BY approved_at, id").bind(now).all()).results;
  let handled = 0;
  for (const c of campaigns) {
    const a = c.approval_id ? await approvalQueue(env).get(c.approval_id) : null;
    if (!a || a.scope !== CAMPAIGN_SCOPE) {
      await stopWith(env, c.id, "Its sign-off could not be read, so nothing more was sent.", null);
      await finish(env, c.id);
      continue;
    }
    const req = a.request;
    if (c.waiting_until) await db.prepare("UPDATE campaigns SET waiting_until = NULL WHERE id = ?").bind(c.id).run();
    for (; ; ) {
      if (handled >= perRun || Date.now() - start >= budget) return { handled, stale: staleRows.results.length };
      const r = await db.prepare(
        `UPDATE campaign_recipients SET status = 'sending', lease = ?
           WHERE campaign_id = ? AND status = 'queued' AND contact_id = (SELECT contact_id FROM campaign_recipients WHERE campaign_id = ? AND status = 'queued' ORDER BY contact_id LIMIT 1)
             AND EXISTS (SELECT 1 FROM campaigns WHERE id = ? AND state = 'sending')
           RETURNING *`
      ).bind((/* @__PURE__ */ new Date()).toISOString(), c.id, c.id, c.id).first();
      if (!r) {
        await finish(env, c.id);
        break;
      }
      const next = await sendOne(env, c, req, r);
      handled++;
      if (next === "day-full") return { handled, stale: staleRows.results.length };
      if (next !== "next") {
        await finish(env, c.id);
        break;
      }
    }
  }
  return { handled, stale: staleRows.results.length };
}
async function recipientCounts(env, id) {
  const db = await database(env);
  const out = { queued: 0, sending: 0, sent: 0, skipped: 0, failed: 0, unknown: 0, cancelled: 0, total: 0 };
  for (const r of (await db.prepare("SELECT status, COUNT(*) AS n FROM campaign_recipients WHERE campaign_id = ? GROUP BY status").bind(id).all()).results) {
    out[r.status] = r.n;
    out.total += r.n;
  }
  return out;
}
var wrap = (text) => ({ kind: "untrusted_text", text, source: "form" });
function view(c, counts) {
  return {
    campaignId: c.id,
    approvalId: c.approval_id,
    name: wrap(c.name),
    channel: c.channel,
    message: { ...c.subject !== null ? { subject: wrap(c.subject) } : {}, body: wrap(c.body) },
    openTracking: { on: c.open_tracking === 1, active: false },
    state: c.state,
    reason: c.reason,
    createdBy: c.created_by,
    createdAt: c.created_at,
    approvedBy: c.approved_by,
    approvedAt: c.approved_at,
    stoppedBy: c.stopped_by,
    finishedAt: c.finished_at,
    waitingUntil: c.waiting_until,
    counts
  };
}
async function listCampaigns(env, limit = 50) {
  const db = await database(env);
  const rows = (await db.prepare("SELECT * FROM campaigns ORDER BY created_at DESC, id DESC LIMIT ?").bind(Math.min(Math.max(1, limit), 200)).all()).results;
  return Promise.all(rows.map(async (c) => view(c, await recipientCounts(env, c.id))));
}
async function getCampaign(env, id) {
  const c = await campaignRow(env, id);
  return c ? view(c, await recipientCounts(env, c.id)) : null;
}
async function campaignRecipients(env, id, o = {}) {
  if (!await campaignRow(env, id)) return null;
  const limit = Math.min(Math.max(1, o.limit ?? 50), RECIPIENTS_PAGE);
  const db = await database(env);
  const rows = (await db.prepare(`SELECT * FROM campaign_recipients WHERE campaign_id = ?${o.after !== void 0 ? " AND contact_id > ?" : ""} ORDER BY contact_id LIMIT ?`).bind(id, ...o.after !== void 0 ? [o.after] : [], limit + 1).all()).results;
  const page = rows.slice(0, limit);
  return {
    recipients: page.map((r) => ({ contactId: r.contact_id, name: r.name === null ? null : wrap(r.name), address: r.address, status: r.status, reason: r.reason, at: r.at })),
    next: rows.length > limit ? page[page.length - 1].contact_id : null
  };
}

// worker/kernel/deletion.ts
var CONTACT_DELETED_EVENT = "crm.contact.deleted";
var DELETED_MARKER = "[deleted contact]";
var CONTACT_SCOPES = ["crm.contacts.read", "crm.contacts.write", "crm.timeline.read", "crm.timeline.write", "crm.consent.write", "crm.fields.write", "crm.deals.read", "crm.deals.write", "notify.contact", "events.subscribe"];
var DeletionError = class extends Error {
};
async function deleteContact(env, contactId, by) {
  if (typeof contactId !== "string" || contactId === "") throw new DeletionError("contactId must be a string");
  const db = await database(env);
  const contact = await db.prepare("SELECT id, email, phone FROM contacts WHERE id = ?").bind(contactId).first();
  if (!contact) return null;
  const id = crypto.randomUUID();
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const listing = await listStatements(db, env, [{ channel: "email", value: contact.email }, { channel: "sms", value: contact.phone }], now);
  const subscribers = new Set(await subscribersOf(env, CONTACT_DELETED_EVENT));
  const expected = (await installedPlugins(env)).filter((p) => subscribers.has(p.name) || effectiveScopes(p.manifest.scopes).some((s) => CONTACT_SCOPES.includes(s))).map((p) => ({ plugin: p.name, status: subscribers.has(p.name) ? "waiting" : "not_subscribed" }));
  for (const k of await keptPluginData(env)) {
    if (!expected.some((e) => e.plugin === k.name)) expected.push({ plugin: k.name, status: "kept_data" });
  }
  const counts = async (table) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE contact_id = ?`).bind(contact.id).first()).n;
  const dealIds = (await db.prepare("SELECT id FROM deals WHERE contact_id = ?").bind(contact.id).all()).results.map((r) => r.id);
  const timelineEntries = await counts("timeline");
  const consentRecords = await counts("contact_consents");
  const phoneNeedles = contact.phone === null ? [] : [contact.phone, ...phoneForms(contact.phone, await defaultCountryCode(env))];
  const needles = [...new Set([contact.id, contact.email, ...phoneNeedles].filter((n) => n !== null && n !== ""))].sort((a, b) => b.length - a.length);
  const sweep = (table, cols) => needles.map(
    (n) => db.prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = CASE WHEN ${c} IS NULL THEN NULL ELSE replace(${c}, ?1, ?2) END`).join(", ")} WHERE ${cols.map((c) => `instr(COALESCE(${c}, ''), ?1) > 0`).join(" OR ")}`).bind(n, DELETED_MARKER)
  );
  await db.batch([
    ...listing,
    db.prepare("DELETE FROM timeline WHERE contact_id = ?").bind(contact.id),
    db.prepare("DELETE FROM consents WHERE contact_id = ?").bind(contact.id),
    db.prepare("DELETE FROM contact_consents WHERE contact_id = ?").bind(contact.id),
    db.prepare("DELETE FROM deals WHERE contact_id = ?").bind(contact.id),
    // Plugin-declared field values and the tag index (issue #168).
    db.prepare("DELETE FROM contact_field_values WHERE contact_id = ?").bind(contact.id),
    db.prepare("DELETE FROM contact_tags WHERE contact_id = ?").bind(contact.id),
    db.prepare("DELETE FROM contacts WHERE id = ?").bind(contact.id),
    // An event about the contact keeps only the marker.
    db.prepare("UPDATE events SET payload = ? WHERE instr(payload, ?) > 0").bind(JSON.stringify({ deletedContact: DELETED_MARKER }), contact.id),
    ...sweep("timeline", ["summary", "data"]),
    ...sweep("contact_field_values", ["text_value"]),
    ...sweep("events", ["payload"]),
    ...sweep("plugin_log", ["message", "data"]),
    ...sweep("notifications", ["title", "body"]),
    ...sweep("workflow_runs", ["outcome"]),
    // Issue #167: the automation send record keeps its place in the daily
    // cap, but no longer names the contact (the row id keeps it unique).
    db.prepare("UPDATE automation_sends SET contact_id = ? || ' ' || id WHERE contact_id = ?").bind(DELETED_MARKER, contact.id),
    // Issue #160: the contact leaves every campaign's frozen list (its
    // address and name with it), whatever the campaign's state, so a
    // campaign waiting for sign-off or still sending never reaches it.
    db.prepare("DELETE FROM campaign_recipients WHERE contact_id = ?").bind(contact.id),
    db.prepare("INSERT INTO contact_deletions (id, deleted_by, deleted_at, event_id, counts) VALUES (?, ?, ?, NULL, ?)").bind(id, by.userId, now, JSON.stringify({ timelineEntries, deals: dealIds.length, consentRecords, approvalsWithdrawn: 0, sendsEnded: 0, approvalsCleaned: 0 })),
    ...expected.map((e) => db.prepare("INSERT INTO contact_deletion_plugins (deletion_id, plugin, status, updated_at) VALUES (?, ?, ?, ?)").bind(id, e.plugin, e.status, now))
  ]);
  let approvalsWithdrawn = 0;
  let approvalsCleaned = 0;
  let sendsEnded = 0;
  let warning;
  try {
    const reason = `The contact this request was about was deleted on request (deletion ${id}), so it was withdrawn and nothing was performed.`;
    const r = await approvalQueue(env).forgetContact(contact.id, needles, DELETED_MARKER, reason, deferredFailure(DEFERRED_CONTACT_DELETED_REASON));
    approvalsWithdrawn = r.withdrawn.length;
    approvalsCleaned = r.scrubbed;
    sendsEnded = r.ended.length;
    for (const t of [...r.withdrawn, ...r.ended]) await signalTicket(env, t);
  } catch (err) {
    console.error(`contact deletion ${id}: the approval queue could not be cleaned: ${errorMessage(err)}`);
    warning = "The contact was deleted, but its details could not be removed from the approval inbox. A waiting message to it can no longer be sent.";
  } finally {
    await db.prepare("UPDATE contact_deletions SET counts = ? WHERE id = ?").bind(JSON.stringify({ timelineEntries, deals: dealIds.length, consentRecords, approvalsWithdrawn, sendsEnded, approvalsCleaned }), id).run();
  }
  for (const e of expected) {
    if (e.status === "not_subscribed") {
      await logSafe(env, e.plugin, "contact.deletion.unconfirmed", `A contact was deleted on request (deletion ${id}), and plugin ${e.plugin} was not told, because it does not handle the ${CONTACT_DELETED_EVENT} event. Data it keeps about that contact may remain.`, { deletionId: id, reason: "not subscribed" });
    } else if (e.status === "kept_data") {
      await logSafe(env, e.plugin, "contact.deletion.unconfirmed", `A contact was deleted on request (deletion ${id}), and plugin ${e.plugin} was not told, because it is uninstalled and its database is kept. Data it keeps about that contact may remain; a reinstall that restores the data lists this deletion.`, { deletionId: id, reason: "uninstalled, data kept" });
    }
  }
  try {
    const ev = await emitEvent(env, "core", CONTACT_DELETED_EVENT, { contactId: contact.id, deletionId: id, dealIds }, null, null);
    await db.prepare("UPDATE contact_deletions SET event_id = ? WHERE id = ?").bind(ev.eventId, id).run();
  } catch (err) {
    console.error(`contact deletion ${id}: the ${CONTACT_DELETED_EVENT} event was not emitted: ${errorMessage(err)}`);
  }
  const done = await getDeletion(env, id);
  return warning ? { ...done, warning } : done;
}
async function logSafe(env, plugin, kind, message, data) {
  try {
    await pluginLog(env, plugin, kind, message, data);
  } catch (err) {
    console.error(`could not log a contact deletion for ${plugin}: ${errorMessage(err)}`);
  }
}
async function recordConfirmations(env, deletionId, confirmed, failed3, notDelivered = []) {
  if (typeof deletionId !== "string") return;
  const db = await database(env);
  if (!await db.prepare("SELECT 1 FROM contact_deletions WHERE id = ?").bind(deletionId).first()) return;
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const set = (plugin, status) => db.prepare("INSERT INTO contact_deletion_plugins (deletion_id, plugin, status, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (deletion_id, plugin) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at").bind(deletionId, plugin, status, now);
  if (confirmed.length + failed3.length + notDelivered.length > 0) await db.batch([...confirmed.map((p) => set(p, "confirmed")), ...failed3.map((p) => set(p, "failed")), ...notDelivered.map((p) => set(p, "not_subscribed"))]);
  for (const p of notDelivered) {
    await logSafe(env, p, "contact.deletion.unconfirmed", `A contact was deleted on request (deletion ${deletionId}), and plugin ${p} was not told: the ${CONTACT_DELETED_EVENT} event was not delivered to it (it no longer subscribes, or it lacks the read scope). Data it keeps about that contact may remain.`, { deletionId, reason: "not delivered" });
  }
  for (const p of confirmed) await logSafe(env, p, "contact.deletion.confirmed", `Plugin ${p} confirmed that it handled the deletion of a contact (deletion ${deletionId}).`, { deletionId });
  for (const p of failed3) {
    await logSafe(env, p, "contact.deletion.unconfirmed", `A contact was deleted on request (deletion ${deletionId}), and plugin ${p} did not confirm it: its ${CONTACT_DELETED_EVENT} handler failed. Data it keeps about that contact may remain.`, { deletionId, reason: "handler failed" });
  }
}
async function missedDeletions(env, plugin, since) {
  const db = await database(env);
  const rows = (await db.prepare("SELECT d.deleted_at AS at FROM contact_deletion_plugins p JOIN contact_deletions d ON d.id = p.deletion_id WHERE p.plugin = ? AND p.status = 'kept_data' AND d.deleted_at >= ? ORDER BY d.deleted_at DESC").bind(plugin, since).all()).results;
  return { count: rows.length, dates: rows.slice(0, 50).map((r) => r.at) };
}
async function withPlugins(env, rows) {
  if (rows.length === 0) return [];
  const db = await database(env);
  const out = [];
  for (const r of rows) {
    const plugins2 = (await db.prepare("SELECT plugin, status, updated_at FROM contact_deletion_plugins WHERE deletion_id = ? ORDER BY plugin").bind(r.id).all()).results.map((p) => ({ plugin: p.plugin, status: p.status, updatedAt: p.updated_at }));
    out.push({ id: r.id, deletedBy: r.deleted_by, deletedAt: r.deleted_at, eventId: r.event_id, counts: JSON.parse(r.counts), plugins: plugins2 });
  }
  return out;
}
async function getDeletion(env, id) {
  const db = await database(env);
  const r = await db.prepare("SELECT * FROM contact_deletions WHERE id = ?").bind(id).first();
  return r ? (await withPlugins(env, [r]))[0] : null;
}
async function listDeletions(env) {
  const db = await database(env);
  return withPlugins(env, (await db.prepare("SELECT * FROM contact_deletions ORDER BY deleted_at DESC, id DESC LIMIT 50").all()).results);
}

// worker/kernel/workflows.ts
import { WorkflowEntrypoint } from "cloudflare:workers";
var ONCE = { retries: { limit: 0, delay: 1e3 } };
var waitMs = (until) => Math.max(1e3, Math.min(MAX_WAIT_MS, Date.parse(until) - Date.now()));
async function adHocTitle(env, userId) {
  if (!userId) return "Sign-off requested by a workspace user";
  const u = await getUser(env, userId);
  const one = (x) => reveal(x, { newlines: false });
  return `Sign-off requested by workspace user ${one(u?.email ?? userId)}${u?.disabled ? " (this user is now disabled)" : ""}`;
}
var TicketWorkflow = class extends WorkflowEntrypoint {
  async run(event, step) {
    const { approvalId } = event.payload;
    const queue = approvalQueue(this.env);
    await step.do("notify approvers", ONCE, async () => {
      const a = await queue.get(approvalId);
      if (!a || a.state !== "pending") return 0;
      const roles = MARKETER_SCOPES.includes(a.scope) ? ["owner", "marketer"] : ["owner"];
      const to = a.approver ? [a.approver.userId] : (await listUsers(this.env, { roles })).filter((u) => u.active).map((u) => u.id);
      return notifyUsers(this.env, "core", to, {
        // A ticket a workspace user asked for over MCP has plugin "core".
        // The requester is named the way the inbox card names them (issue
        // #31): by email, or the user id if the user is gone, with hidden
        // characters shown. Plain text; nothing the user typed as a name.
        // A workspace user asked to turn an automation on (issue #167); its
        // name is a manifest identifier the validator checked.
        // A campaign (issue #160): its size only; the name is the person's.
        title: a.scope === CAMPAIGN_SCOPE ? `Sign-off requested: a campaign to ${Number(a.request.audience?.recipients ?? 0).toLocaleString("en-US")} contacts` : a.plugin === CORE_REQUESTER ? await adHocTitle(this.env, a.requestedBy?.userId) : a.scope === AUTOMATION_SCOPE ? `Sign-off requested: turn on automation ${a.request.automation} of plugin ${a.plugin}` : `Sign-off requested by plugin ${a.plugin}`,
        body: a.scope === AUTOMATION_SCOPE ? "Its messages would then be sent without a sign-off each. Open the approval inbox to see every text, the trigger, the daily cap and the end date." : a.scope === CAMPAIGN_SCOPE ? "One approval sends one message to every contact on its list. Open the approval inbox to see the message, the segment, the recipients and what was left out." : `Permission used: ${a.scope}. Open the approval inbox to see exactly what it asks for.`,
        link: "#/approvals"
      });
    });
    const timeout = await step.do("wait time", async () => waitMs(event.payload.expiresAt));
    try {
      await step.waitForEvent("wait for decision", { type: "decided", timeout });
    } catch (err) {
      if (!isWaitTimeout(err)) throw err;
      await step.do("expire", async () => (await queue.expire(approvalId)).changed);
      await step.do("end waiting send", async () => {
        const a = await queue.get(approvalId);
        return a ? endExpiredDeferred(this.env, a) : false;
      });
    }
    const state = await step.do("read outcome", async () => (await queue.get(approvalId))?.state ?? "missing");
    await step.do("end campaign", ONCE, async () => {
      const a = await queue.get(approvalId);
      return a ? endCampaignTicket(this.env, a) : false;
    });
    await step.do("tell plugin", ONCE, async () => {
      const a = await queue.get(approvalId);
      if (!a || a.state === "pending" || isKernelScope(a.scope) || a.plugin === CORE_REQUESTER) return { called: false };
      try {
        return { called: await plugins(this.env, a.plugin).approvalDecided(toStatus(a)) };
      } catch (err) {
        return { called: false, error: errorMessage(err) };
      }
    });
    return { state };
  }
};
async function setPhase(env, id, phase, outcome) {
  const db = await database(env);
  await db.prepare(`UPDATE workflow_runs SET phase = ?, outcome = COALESCE(?, outcome), updated_at = ? WHERE instance_id = ?${phase === "done" ? "" : " AND phase != 'done'"}`).bind(phase, outcome === void 0 ? null : JSON.stringify(outcome), (/* @__PURE__ */ new Date()).toISOString(), id).run();
}
async function stillAllowed(env, plugin, workflow, instanceId) {
  const db = await database(env);
  const run = await db.prepare("SELECT phase FROM workflow_runs WHERE instance_id = ?").bind(instanceId).first();
  if (run?.phase === "done") return "the kernel already ended this run";
  const m = await plugins(env, plugin).manifest();
  if (!m) return `plugin ${plugin} is not installed`;
  if (!effectiveScopes(m.scopes).includes("workflows.run")) return `plugin ${plugin} no longer holds workflows.run`;
  if (!(m.workflows ?? []).some((w) => w.name === workflow)) return `plugin ${plugin} no longer declares workflow ${workflow}`;
  return null;
}
async function runLog(env, plugin, kind, message, data) {
  try {
    await pluginLog(env, plugin, kind, message, data);
  } catch (err) {
    console.error(`could not write the run log of ${plugin}: ${errorMessage(err)}`);
  }
}
var PluginWorkflow = class extends WorkflowEntrypoint {
  async run(event, step) {
    const { plugin, workflow, steps, input } = event.payload;
    const cause = event.payload.cause ?? null;
    const startedBy = event.payload.startedBy ?? null;
    const id = event.instanceId;
    const n = steps.length;
    const where = (i) => `Workflow ${workflow}, step ${i + 1} of ${n}`;
    const log2 = (name, kind, message, data = {}) => step.do(name, async () => runLog(this.env, plugin, kind, message, { instanceId: id, workflow, ...data }));
    await log2("log start", "workflow.started", `Workflow ${workflow} started with ${n} steps.`);
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      const blocked = await step.do(`check ${i}`, async () => stillAllowed(this.env, plugin, workflow, id));
      if (blocked !== null) {
        const out = { outcome: "stopped", step: i, reason: blocked };
        await step.do(`phase ${i} stopped`, async () => setPhase(this.env, id, "done", out));
        await log2(`log ${i} stopped`, "workflow.stopped", `${where(i)}: stopped, because ${blocked}.`, { step: i + 1 });
        return out;
      }
      if ("sleep" in s) {
        await step.do(`phase ${i} sleeping`, async () => setPhase(this.env, id, "sleeping"));
        await log2(`log ${i} sleep`, "workflow.waiting", `${where(i)}: waiting ${s.sleep}.`, { step: i + 1 });
        await step.sleep(`sleep ${i}`, testSleepMs(parseDuration(s.sleep) ?? 1e3, this.env));
        continue;
      }
      const r = await step.do(`call ${i} ${s.call}`, ONCE, async () => {
        await setPhase(this.env, id, "running");
        try {
          const res = await plugins(this.env, plugin).callAction(s.call, input, { origin: "workflow" }, cause, startedBy, { instanceId: id, workflow, step: i, action: s.call, trigger: event.payload.trigger ?? null, steps });
          return res.ok ? {} : { failed: res.error };
        } catch (err) {
          return { failed: errorMessage(err) };
        }
      });
      if (r.failed !== void 0) {
        const out = { outcome: "failed", step: i, error: r.failed };
        await step.do(`phase ${i} failed`, async () => setPhase(this.env, id, "done", out));
        await log2(`log ${i} failed`, "workflow.failed", `${where(i)}: action ${s.call} failed, so the workflow ended. The error is in the details.`, { step: i + 1, error: pluginText(r.failed) });
        return out;
      }
      await log2(`log ${i} call`, "workflow.ran", `${where(i)}: ran action ${s.call}.`, { step: i + 1, action: s.call });
    }
    await step.do("phase done", async () => setPhase(this.env, id, "done", { outcome: "complete" }));
    await log2("log done", "workflow.finished", `Workflow ${workflow} finished.`);
    return { outcome: "complete" };
  }
};
var WorkflowInputError = class extends Error {
};
async function startRun(env, plugin, declared, name, input, options, cause = null, startedBy = null, trigger = null) {
  const wf = declared.find((w) => w.name === name);
  if (!wf) throw new WorkflowInputError(`workflow ${name} is not declared in the manifest of plugin ${plugin}`);
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new WorkflowInputError("input must be an object");
  if (JSON.stringify(input).length > 16384) throw new WorkflowInputError("input must be at most 16384 characters as JSON");
  if (options?.key !== void 0 && (typeof options.key !== "string" || options.key === "" || options.key.length > 200)) throw new WorkflowInputError("key must be 1 to 200 characters");
  const instanceId = options?.key !== void 0 ? `w-${await sha256(`${plugin}
${name}
${options.key}`)}` : `w-${crypto.randomUUID()}`;
  const db = await database(env);
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const ins = await db.prepare("INSERT OR IGNORE INTO workflow_runs (instance_id, plugin, workflow, phase, started_at, updated_at) VALUES (?, ?, ?, 'running', ?, ?)").bind(instanceId, plugin, name, now, now).run();
  if (ins.meta.changes === 0) return { instanceId };
  try {
    await env.PLUGIN_WORKFLOWS.create({ id: instanceId, params: { plugin, workflow: name, steps: wf.steps, input, cause, ...startedBy ? { startedBy } : {}, ...trigger ? { trigger } : {} } });
  } catch (err) {
    if (/already_exists|already exists/i.test(errorMessage(err))) return { instanceId };
    await db.prepare("DELETE FROM workflow_runs WHERE instance_id = ?").bind(instanceId).run();
    throw err;
  }
  return { instanceId };
}
async function ownRun(env, plugin, instanceId) {
  if (typeof instanceId !== "string") return null;
  const db = await database(env);
  return db.prepare("SELECT * FROM workflow_runs WHERE instance_id = ? AND plugin = ?").bind(instanceId, plugin).first();
}
async function runStatus(env, plugin, instanceId) {
  const row = await ownRun(env, plugin, instanceId);
  if (!row) return null;
  const st = (await (await env.PLUGIN_WORKFLOWS.get(row.instance_id)).status()).status;
  const parked = row.phase === "sleeping";
  const outcome = row.outcome === null ? null : JSON.parse(row.outcome);
  const endedBadly = outcome?.outcome === "failed" || outcome?.outcome === "stopped";
  const state = st === "complete" ? endedBadly ? "errored" : "complete" : st === "errored" ? "errored" : st === "terminated" ? "cancelled" : parked ? "waiting" : "running";
  return {
    instanceId: row.instance_id,
    workflow: row.workflow,
    state,
    startedAt: row.started_at,
    ...row.outcome !== null ? { outcome: JSON.parse(row.outcome) } : {}
  };
}
async function cancelRun(env, plugin, instanceId) {
  const row = await ownRun(env, plugin, instanceId);
  if (!row) throw new WorkflowInputError("no such workflow run for this plugin");
  await (await env.PLUGIN_WORKFLOWS.get(row.instance_id)).terminate();
  await setPhase(env, row.instance_id, "done", { outcome: "cancelled" });
  await runLog(env, plugin, "workflow.cancelled", `Workflow ${row.workflow} was cancelled by the plugin.`, { instanceId: row.instance_id, workflow: row.workflow });
}
async function stopRunsOf(env, plugin, reason) {
  const db = await database(env);
  const rows = (await db.prepare("SELECT * FROM workflow_runs WHERE plugin = ? AND phase != 'done'").bind(plugin).all()).results;
  for (const row of rows) {
    try {
      await (await env.PLUGIN_WORKFLOWS.get(row.instance_id)).terminate();
    } catch (err) {
      console.error(`could not terminate workflow run ${row.instance_id} of ${plugin}: ${errorMessage(err)}`);
    }
    await setPhase(env, row.instance_id, "done", { outcome: "stopped", reason });
    await runLog(env, plugin, "workflow.stopped", `Workflow ${row.workflow} was stopped, because ${reason}.`, { instanceId: row.instance_id, workflow: row.workflow });
  }
  return rows.length;
}
var EventWorkflow = class extends WorkflowEntrypoint {
  async run(event, step) {
    const text = await step.do("load event", async () => JSON.stringify(await loadEvent(this.env, event.payload.eventId)));
    const ev = JSON.parse(text);
    if (!ev) return { delivered: [], failed: [] };
    const subs = await step.do("find subscribers", async () => {
      const all = await subscribersOf(this.env, ev.event.type);
      await noticeWithheld(this.env, ev.event.type);
      const echo = all.filter((n) => ev.chain.includes(n));
      for (const n of echo) await recordEcho(this.env, n, { type: ev.event.type, eventId: ev.event.eventId, rootId: ev.rootId, chain: ev.chain });
      return all.filter((n) => !ev.chain.includes(n));
    });
    const delivered = [];
    const failed3 = [];
    const handled = [];
    for (const name of subs) {
      try {
        const r = await step.do(`deliver to ${name}`, { retries: { limit: 2, delay: 1e3, backoff: "constant" } }, async () => (await plugins(this.env, name).deliverEvent(ev)).delivered);
        if (r) delivered.push(name);
        if (r) handled.push(name);
      } catch {
        failed3.push(name);
      }
    }
    if (ev.event.type === CONTACT_DELETED_EVENT) {
      const deletionId = ev.event.payload.value.deletionId;
      const notDelivered = subs.filter((n) => !handled.includes(n) && !failed3.includes(n));
      await step.do("record the deletion confirmations", async () => {
        await recordConfirmations(this.env, deletionId, handled, failed3, notDelivered);
        return true;
      });
    }
    return { delivered, failed: failed3 };
  }
};
async function runCrons(env, at) {
  const out = [];
  for (const p of await installedPlugins(env)) {
    for (const c of p.manifest.crons ?? []) {
      if (!cronMatches(c.schedule, at)) continue;
      try {
        await plugins(env, p.name).runCron(c.name);
        out.push({ plugin: p.name, cron: c.name, ok: true });
      } catch (err) {
        out.push({ plugin: p.name, cron: c.name, ok: false, error: errorMessage(err) });
      }
    }
  }
  return out;
}

// worker/kernel/uninstall.ts
var UNINSTALL_SCOPE = "kernel.uninstall";
var isKeptChoice = (v) => v === "restore" || v === "clean";
async function requestUninstall(env, name, opts = {}) {
  if (opts.deleteData !== void 0 && typeof opts.deleteData !== "boolean") return { ok: false, status: 400, error: "deleteData must be true or false" };
  const deleteData = opts.deleteData === true;
  const current = await plugins(env, name).installed();
  if (!current) return { ok: false, status: 404, error: "plugin is not installed" };
  const queue = approvalQueue(env);
  if ((await queue.list({ plugin: name, state: "pending", limit: 500 })).some((a) => a.scope === UNINSTALL_SCOPE)) {
    return { ok: false, status: 409, error: `an uninstall of ${name} is already waiting for sign-off` };
  }
  const manifest = JSON.parse(current.bundle["manifest.json"]);
  const displayName = manifest.displayName ?? name;
  const request = { fromHash: current.hash, fromVersion: current.version, displayName, deleteData };
  const ticket = await queue.create({
    plugin: name,
    scope: UNINSTALL_SCOPE,
    title: `Uninstall ${displayName} ${current.version}${deleteData ? " and delete its data now" : ""}`,
    request
  });
  return { ok: true, ticket };
}
async function uninstallFacts(env, plugin, self) {
  const db = await database(env);
  const runs = await db.prepare("SELECT COUNT(*) AS n FROM workflow_runs WHERE plugin = ? AND phase != 'done'").bind(plugin).first();
  const pending = (await approvalQueue(env).list({ plugin, state: "pending", limit: 500 })).filter((a) => a.approvalId !== self);
  return {
    livePages: (await livePages(env, { plugin })).map((p) => p.path),
    pendingTickets: pending.length,
    runningWorkflows: runs?.n ?? 0,
    credentials: (await listSecrets(env, plugin)).map((s) => s.name)
  };
}
async function uninstallPayload(env, a) {
  const req = a.request;
  const base = { kind: "plugin_uninstall", fromVersion: req.fromVersion, deleteData: req.deleteData, keepDays: KEEP_DATA_DAYS };
  if (a.state !== "pending") return base;
  const installed = await plugins(env, a.plugin).installed();
  return {
    ...base,
    // The version installed now; if it is not the one the ticket was made
    // against, approving it is refused (the supervisor checks fromHash).
    installedVersion: installed?.version ?? null,
    sameVersion: installed?.hash === req.fromHash,
    ...await uninstallFacts(env, a.plugin, a.approvalId)
  };
}
async function keptDataView(env, plugin, choice, next) {
  const sup = plugins(env, plugin);
  const kept = await sup.keptData();
  if (!kept && !choice) return {};
  let about = {};
  if (kept) {
    const old = await sup.versionBundle(kept.hash);
    let m = {};
    try {
      m = JSON.parse(old?.["manifest.json"] ?? "{}");
    } catch {
    }
    about = {
      version: kept.version,
      uninstalledAt: kept.uninstalledAt,
      deleteAfter: kept.deleteAfter,
      displayName: typeof m.displayName === "string" ? m.displayName : plugin,
      author: typeof m.author?.name === "string" ? m.author.name : null,
      sameCode: old !== null && old["worker.ts"] === next["worker.ts"],
      // Contacts deleted on request while it was uninstalled: it was never
      // told, so restored data may still hold them (issue #163).
      missedDeletions: await missedDeletions(env, plugin, kept.uninstalledAt)
    };
  }
  return { keptData: { choice: choice ?? null, exists: kept !== null, ...about } };
}
async function withdrawLeftovers(env, name) {
  if (await plugins(env, name).installed()) return [];
  const reason = `The plugin ${name} was uninstalled before this request was decided, so it was withdrawn and nothing was performed.`;
  const ids = await approvalQueue(env).withdrawPending(name, reason, "kernel.install");
  for (const id of ids) await signalTicket(env, id);
  return ids;
}
async function performUninstall(env, a) {
  const req = a.request;
  const by = a.decidedBy?.userId ?? "unknown";
  const keepUntil = new Date(Date.now() + KEEP_DATA_DAYS * DAY_MS).toISOString();
  const r = await plugins(env, a.plugin).uninstall({ fromHash: req.fromHash, deleteData: req.deleteData, keepUntil });
  if (!r.ok) {
    const reason2 = `The plugin was not uninstalled: ${r.error}.`;
    return { ok: false, error: reason2, reason: reason2 };
  }
  const warnings = [];
  const step = async (what, fn, fallback) => {
    try {
      return await fn();
    } catch (err) {
      warnings.push(`${what}: ${errorMessage(err)}`);
      return fallback;
    }
  };
  const name = a.plugin;
  await step("remove from the plugin list", () => unregister(env, name), void 0);
  await step("stop it carrying messages", async () => {
    await forgetChannelChoices(env, name);
    await deletePluginEventsSecret(env, name);
  }, void 0);
  const reason = `The plugin ${name} was uninstalled (sign-off ${a.approvalId}), so this request was withdrawn and nothing was performed.`;
  const withdrawn = await step("withdraw its waiting sign-offs", async () => approvalQueue(env).withdrawPending(name, reason), []);
  for (const id of withdrawn) await signalTicket(env, id);
  const pages = await step(
    "take its public pages down",
    async () => {
      const out = [];
      for (const p of await livePages(env, { plugin: name })) if (await unpublishPage(env, p.path, { userId: by })) out.push(p.path);
      return out;
    },
    []
  );
  const runs = await step("stop its workflow runs", () => stopRunsOf(env, name, `plugin ${name} was uninstalled`), 0);
  await step("end its automations", () => endAutomations(env, name, `the plugin was uninstalled (sign-off ${a.approvalId}).`), 0);
  const keys = await step(
    "remove its keys",
    async () => {
      let n = 0;
      for (const s of await listSecrets(env, name)) if (await deleteSecret(env, name, s.name)) n++;
      return n;
    },
    0
  );
  await step(
    "record the kept data",
    () => r.dataKeptUntil ? recordKeptData(env, { name, displayName: req.displayName, version: r.version, uninstalledAt: (/* @__PURE__ */ new Date()).toISOString(), deleteAfter: r.dataKeptUntil, uninstalledBy: by }) : forgetKeptData(env, name),
    void 0
  );
  const data = r.dataKeptUntil ? `Its database is kept until ${r.dataKeptUntil}.` : "Its database was deleted.";
  await step(
    "write the log",
    () => pluginLog(
      env,
      name,
      "plugin.uninstalled",
      `Plugin ${name} ${r.version} was uninstalled by workspace user ${by} (sign-off ${a.approvalId}). ${withdrawn.length} waiting sign-off${withdrawn.length === 1 ? " was" : "s were"} withdrawn, ${pages.length} public page${pages.length === 1 ? " was" : "s were"} taken down, ${runs} workflow run${runs === 1 ? " was" : "s were"} stopped and ${keys} key${keys === 1 ? " was" : "s were"} removed. ${data}`,
      // A step that failed is in the log too, so the Owner can find it.
      { approvalId: a.approvalId, version: r.version, withdrawn, pages, workflowsStopped: runs, keysRemoved: keys, dataKeptUntil: r.dataKeptUntil, ...warnings.length ? { warnings: [...warnings] } : {} }
    ),
    void 0
  );
  return { ok: true, version: r.version, withdrawn: withdrawn.length, pagesTakenDown: pages, workflowsStopped: runs, keysRemoved: keys, dataKeptUntil: r.dataKeptUntil, ...warnings.length ? { warnings } : {} };
}
async function deleteKeptData(env, name, by) {
  const kept = await plugins(env, name).deleteKeptData();
  await forgetKeptData(env, name);
  if (!kept) return false;
  try {
    await pluginLog(env, name, "plugin.data-deleted", `The kept database of plugin ${name} ${kept.version} was deleted by workspace user ${by.userId}.`, { version: kept.version, by: by.userId });
  } catch (err) {
    console.error(`could not log the deletion of the kept data of ${name}: ${errorMessage(err)}`);
  }
  return true;
}

// worker/kernel/approvals.ts
var DEFAULT_EXPIRY_MS = 30 * DAY_MS;
function requesterOf(r) {
  if (r.requested_by) return r.requested_by;
  if (r.plugin !== CORE_REQUESTER) return null;
  const id = JSON.parse(r.request)?.requestedBy?.userId;
  return typeof id === "string" ? id : null;
}
var fromRow = (r) => ({
  approvalId: r.id,
  plugin: r.plugin,
  scope: r.scope,
  title: r.title,
  request: JSON.parse(r.request),
  state: r.state,
  createdAt: r.created_at,
  expiresAt: r.expires_at ?? new Date(Date.parse(r.created_at) + DEFAULT_EXPIRY_MS).toISOString(),
  ...r.approver ? { approver: { userId: r.approver } } : {},
  ...requesterOf(r) ? { requestedBy: { userId: requesterOf(r) } } : {},
  ...r.run_by ? { runBy: { userId: r.run_by } } : {},
  ...r.decided_at ? { decidedAt: r.decided_at } : {},
  ...r.decided_by ? { decidedBy: { userId: r.decided_by } } : {},
  ...r.comment !== null ? { comment: { kind: "untrusted_text", text: r.comment, source: "approver_comment" } } : {},
  ...r.result !== null ? { result: JSON.parse(r.result) } : {},
  ...r.deferred_until && r.result === null ? { deferredUntil: r.deferred_until } : {},
  ...r.withdrawn_reason ? { withdrawnReason: r.withdrawn_reason } : {}
});
function toStatus(a) {
  return {
    approvalId: a.approvalId,
    // "withdrawn" is not a contract state: as with an expired ticket, nobody
    // decided it and nothing was performed.
    state: a.state === "withdrawn" ? "expired" : a.state,
    scope: a.scope,
    createdAt: a.createdAt,
    ...a.decidedAt ? { decidedAt: a.decidedAt } : {},
    ...a.decidedBy ? { decidedBy: a.decidedBy } : {},
    ...a.comment ? { comment: a.comment } : {},
    ...a.result ? { result: a.result } : {}
  };
}
var ApprovalQueue = class extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY, plugin TEXT NOT NULL, scope TEXT NOT NULL, title TEXT NOT NULL, request TEXT NOT NULL,
        state TEXT NOT NULL, created_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT, comment TEXT, result TEXT
      );
      CREATE INDEX IF NOT EXISTS approvals_plugin ON approvals (plugin, created_at);
    `);
    const cols = new Set(ctx.storage.sql.exec("PRAGMA table_info(approvals)").toArray().map((c) => c.name));
    if (!cols.has("expires_at")) ctx.storage.sql.exec("ALTER TABLE approvals ADD COLUMN expires_at TEXT");
    if (!cols.has("approver")) ctx.storage.sql.exec("ALTER TABLE approvals ADD COLUMN approver TEXT");
    if (!cols.has("requested_by")) ctx.storage.sql.exec("ALTER TABLE approvals ADD COLUMN requested_by TEXT");
    if (!cols.has("run_by")) ctx.storage.sql.exec("ALTER TABLE approvals ADD COLUMN run_by TEXT");
    if (!cols.has("deferred_until")) ctx.storage.sql.exec("ALTER TABLE approvals ADD COLUMN deferred_until TEXT");
    if (!cols.has("deferred_lease")) ctx.storage.sql.exec("ALTER TABLE approvals ADD COLUMN deferred_lease TEXT");
    if (!cols.has("withdrawn_reason")) ctx.storage.sql.exec("ALTER TABLE approvals ADD COLUMN withdrawn_reason TEXT");
    this.backfillRequesters();
  }
  // Tickets created before issue #27 kept the requester inside the request.
  // Copied into the column, so the requester can read them. Runs on
  // every start; it touches only rows still missing the column.
  backfillRequesters() {
    this.ctx.storage.sql.exec(
      "UPDATE approvals SET requested_by = json_extract(request, '$.requestedBy.userId') WHERE requested_by IS NULL AND plugin = 'core' AND json_type(request, '$.requestedBy.userId') = 'text'"
    );
  }
  // Test routes only (issue #31): resets this object, so the next call runs
  // the constructor again, as after an eviction or a deploy.
  restartForTest() {
    this.ctx.abort("restart for test");
  }
  // Stores the ticket and starts its Workflow (expiry, notifications, telling
  // the plugin). If the Workflow cannot start, the ticket is removed again:
  // a ticket that can never expire or be announced is not created.
  // `maxPending`: refuse (PENDING_LIMIT_ERROR) when this plugin already has
  // that many pending tickets of this scope, or of `pendingScopes` together
  // when given (the send cap, issue #164). Checked and inserted with no
  // await in between, so two calls cannot both take the last place.
  async create(input) {
    if (input.maxPending !== void 0) {
      const scopes = input.pendingScopes?.length ? [...input.pendingScopes] : [input.scope];
      const { n } = this.ctx.storage.sql.exec(`SELECT COUNT(*) AS n FROM approvals WHERE plugin = ? AND scope IN (${scopes.map(() => "?").join(", ")}) AND state = 'pending'`, input.plugin, ...scopes).one();
      if (n >= input.maxPending) throw new Error(`${PENDING_LIMIT_ERROR}: ${n}`);
    }
    const id = crypto.randomUUID();
    const now = Date.now();
    const expiresAt = new Date(now + (input.expiresInMs ?? DEFAULT_EXPIRY_MS)).toISOString();
    this.ctx.storage.sql.exec(
      "INSERT INTO approvals (id, plugin, scope, title, request, state, created_at, expires_at, approver, requested_by, run_by) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)",
      id,
      input.plugin,
      input.scope,
      input.title,
      JSON.stringify(input.request),
      new Date(now).toISOString(),
      expiresAt,
      input.approver ?? null,
      input.requestedBy ?? null,
      input.runBy ?? null
    );
    try {
      await this.env.TICKETS.create({ id, params: { approvalId: id, expiresAt } });
    } catch (err) {
      this.ctx.storage.sql.exec("DELETE FROM approvals WHERE id = ?", id);
      throw new Error(`the approval could not be queued: ${errorMessage(err)}`);
    }
    return { status: "pending_approval", approvalId: id };
  }
  get(id) {
    const row = this.ctx.storage.sql.exec("SELECT * FROM approvals WHERE id = ?", id).toArray()[0];
    return row ? fromRow(row) : null;
  }
  // `pluginCreated` leaves out the kernel's own install and upgrade tickets.
  // `approver` keeps only tickets that name this user as approver.
  // `requester` keeps only tickets this user asked for (requested_by) or
  // whose send their action queued (run_by).
  // `decider` keeps tickets that name this user as approver or have one of
  // these scopes (a Marketer's sends, issue #165).
  list(filter = {}) {
    const where = [];
    const args = [];
    if (filter.plugin !== void 0) where.push("plugin = ?"), args.push(filter.plugin);
    if (filter.pluginCreated) where.push("scope NOT LIKE 'kernel.%'");
    if (filter.state !== void 0) where.push("state = ?"), args.push(filter.state);
    if (filter.approver !== void 0) where.push("approver = ?"), args.push(filter.approver);
    if (filter.requester !== void 0) where.push("(requested_by = ? OR run_by = ?)"), args.push(filter.requester, filter.requester);
    if (filter.decider !== void 0) {
      where.push(`(approver = ?${filter.decider.scopes.map(() => " OR scope = ?").join("")})`);
      args.push(filter.decider.userId, ...filter.decider.scopes);
    }
    const limit = Math.min(Math.max(Number(filter.limit ?? 100) || 100, 1), 500);
    const order = filter.newestFirst ? "created_at DESC, id DESC" : "created_at, id";
    const sql = `SELECT * FROM approvals ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${order} LIMIT ${limit}`;
    return this.ctx.storage.sql.exec(sql, ...args).toArray().map(fromRow);
  }
  // Moves a pending ticket to a decision. `changed` is false when the ticket
  // was no longer pending (decided or expired): the caller must then perform
  // nothing. A ticket past its expiry cannot be decided even if its Workflow
  // has not expired it yet. Who may decide is the API route's check (role
  // only, issue #213); this is only the state guard.
  decide(id, decision, by, comment) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const { rowsWritten } = this.ctx.storage.sql.exec(
      "UPDATE approvals SET state = ?, decided_at = ?, decided_by = ?, comment = ? WHERE id = ? AND state = 'pending' AND (expires_at IS NULL OR expires_at > ?)",
      decision,
      now,
      by.userId,
      comment ?? null,
      id,
      now
    );
    return { changed: rowsWritten > 0, approval: this.get(id) };
  }
  // No reply: called by the ticket's Workflow when its wait times out. Only
  // a pending ticket whose time is up (a few seconds of clock slack) expires.
  expire(id) {
    const now = Date.now();
    const { rowsWritten } = this.ctx.storage.sql.exec(
      "UPDATE approvals SET state = 'expired', decided_at = ? WHERE id = ? AND state = 'pending' AND expires_at <= ?",
      new Date(now).toISOString(),
      id,
      new Date(now + 5e3).toISOString()
    );
    return { changed: rowsWritten > 0, approval: this.get(id) };
  }
  // Issue #166: closes every pending ticket of an uninstalled plugin, its own
  // sends and sign-offs and the kernel's tickets for it alike. One guarded
  // UPDATE: a ticket decided first keeps its decision, and a withdrawn ticket
  // can never be decided (decide() needs 'pending'). Returns the ids.
  // `exceptScope` leaves that scope's tickets pending (a reinstall keeps
  // other install requests of the name).
  withdrawPending(plugin, reason, exceptScope = null) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    return this.ctx.storage.sql.exec("UPDATE approvals SET state = 'withdrawn', decided_at = ?, withdrawn_reason = ? WHERE plugin = ? AND state = 'pending' AND scope IS NOT ? RETURNING id", now, reason, plugin, exceptScope).toArray().map((r) => r.id);
  }
  // Issue #163: a contact was deleted on request. Every ticket that holds its
  // data loses it, and every such ticket still pending is withdrawn first, so
  // nothing is ever performed from altered content.
  // - A contact message to it (request.recipient.contactId) has its recipient
  //   and its message replaced wholesale by the marker (types kept: strings
  //   stay strings, the address fields become null). The template it was
  //   written from, with the placeholder values (issue #159), is removed.
  // - Then every ticket's title, request, comment and result has each of
  //   `needles` (the contact id, its email and phone, exactly as stored)
  //   replaced by the marker. None of them, nor the marker, holds a quote or
  //   a backslash, so the stored JSON stays valid.
  // Returns the ids withdrawn and how many tickets were changed.
  // - An approved message to it still waiting for the daily sending limit
  //   (issue #164) is ended with `endedResult`, kernel text, and is never
  //   sent; its ids come back in `ended` so the caller wakes their Workflows.
  forgetContact(contactId, needles, marker, reason, endedResult) {
    const sql = this.ctx.storage.sql;
    const terms = needles.filter((n) => n !== "");
    const match = terms.map(() => "(instr(title, ?) > 0 OR instr(request, ?) > 0 OR instr(COALESCE(comment, ''), ?) > 0 OR instr(COALESCE(result, ''), ?) > 0)").join(" OR ");
    const args = terms.flatMap((t) => [t, t, t, t]);
    const ids = sql.exec(`SELECT id FROM approvals WHERE json_extract(request, '$.recipient.contactId') = ?${match ? ` OR ${match}` : ""}`, contactId, ...args).toArray().map((r) => r.id);
    if (ids.length === 0) return { withdrawn: [], ended: [], scrubbed: 0 };
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const withdrawn = [];
    const ended = [];
    for (const id of ids) {
      if (sql.exec("UPDATE approvals SET state = 'withdrawn', decided_at = ?, withdrawn_reason = ? WHERE id = ? AND state = 'pending'", now, reason, id).rowsWritten > 0) withdrawn.push(id);
      if (sql.exec(
        "UPDATE approvals SET result = ?, deferred_until = NULL, deferred_lease = NULL WHERE id = ? AND state = 'approved' AND result IS NULL AND deferred_until IS NOT NULL AND json_extract(request, '$.recipient.contactId') = ?",
        JSON.stringify(endedResult),
        id,
        contactId
      ).rowsWritten > 0)
        ended.push(id);
      sql.exec(`UPDATE approvals SET request = json_set(request, '$.message.subject', ?) WHERE id = ? AND json_extract(request, '$.recipient.contactId') = ? AND json_type(request, '$.message.subject') = 'text'`, marker, id, contactId);
      sql.exec(
        `UPDATE approvals SET request = json_remove(json_set(request, '$.recipient', json_object('contactId', ?, 'name', NULL, 'email', NULL, 'phone', NULL), '$.message.contactId', ?, '$.message.body', ?), '$.template')
          WHERE id = ? AND json_extract(request, '$.recipient.contactId') = ?`,
        marker,
        marker,
        marker,
        id,
        contactId
      );
      for (const t of terms) {
        sql.exec(
          "UPDATE approvals SET title = replace(title, ?, ?), request = replace(request, ?, ?), comment = CASE WHEN comment IS NULL THEN NULL ELSE replace(comment, ?, ?) END, result = CASE WHEN result IS NULL THEN NULL ELSE replace(result, ?, ?) END WHERE id = ?",
          t,
          marker,
          t,
          marker,
          t,
          marker,
          t,
          marker,
          id
        );
      }
    }
    return { withdrawn, ended, scrubbed: ids.length };
  }
  setResult(id, result) {
    this.ctx.storage.sql.exec("UPDATE approvals SET result = ?, deferred_until = NULL, deferred_lease = NULL WHERE id = ? AND state = 'approved' AND result IS NULL", JSON.stringify(result), id);
    return this.get(id);
  }
  // Issue #164: an approved send over the daily limit waits until `until`.
  defer(id, until) {
    this.ctx.storage.sql.exec("UPDATE approvals SET deferred_until = ?, deferred_lease = NULL WHERE id = ? AND state = 'approved' AND result IS NULL", until, id);
    return this.get(id);
  }
  // The cron's claim on the oldest deferred send that is due and still
  // inside its life, taken right before it is sent. Selected and leased with
  // no await in between, so two cron runs never both take it. A leased
  // ticket is never claimed again: a run that stopped part-way may have sent
  // it, so endStaleDeferred ends it instead, and a message is never sent
  // twice. defer() clears the lease, which is safe: the daily limit refuses
  // (SendDeferred) before the channel is called.
  claimDeferred() {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const row = this.ctx.storage.sql.exec(
      "SELECT * FROM approvals WHERE state = 'approved' AND result IS NULL AND deferred_until IS NOT NULL AND deferred_until <= ? AND deferred_lease IS NULL AND (expires_at IS NULL OR expires_at > ?) ORDER BY deferred_until, decided_at, id LIMIT 1",
      now,
      now
    ).toArray()[0];
    if (!row) return null;
    this.ctx.storage.sql.exec("UPDATE approvals SET deferred_lease = ? WHERE id = ?", now, row.id);
    return fromRow(row);
  }
  // Waiting sends whose run stopped before it finished (a lease older than
  // DEFERRED_STALE_MS, with no result): each gets `result` as its outcome,
  // once, and is never sent again.
  endStaleDeferred(result) {
    const cutoff = new Date(Date.now() - DEFERRED_STALE_MS).toISOString();
    const rows = this.ctx.storage.sql.exec("SELECT * FROM approvals WHERE state = 'approved' AND result IS NULL AND deferred_lease IS NOT NULL AND deferred_lease <= ?", cutoff).toArray();
    for (const r of rows) {
      this.ctx.storage.sql.exec("UPDATE approvals SET result = ?, deferred_until = NULL, deferred_lease = NULL WHERE id = ? AND result IS NULL", JSON.stringify(result), r.id);
    }
    return rows.map((r) => this.get(r.id));
  }
  // Called by the ticket's Workflow when its wait ends: a send still waiting
  // for the daily limit, not leased, and past its life gets `result` and is
  // never sent. True when it did.
  endExpiredDeferred(id, result) {
    const { rowsWritten } = this.ctx.storage.sql.exec(
      "UPDATE approvals SET result = ?, deferred_until = NULL WHERE id = ? AND state = 'approved' AND result IS NULL AND deferred_until IS NOT NULL AND deferred_lease IS NULL AND expires_at <= ?",
      JSON.stringify(result),
      id,
      new Date(Date.now() + 5e3).toISOString()
    );
    return rowsWritten > 0;
  }
  // Test routes only (issue #164): moves a ticket's expiry or lease into the
  // past, as if time had gone by.
  backdateForTest(id, what) {
    if (what.expired) this.ctx.storage.sql.exec("UPDATE approvals SET expires_at = ? WHERE id = ?", new Date(Date.now() - 1e3).toISOString(), id);
    if (typeof what.leaseMinutesAgo === "number") this.ctx.storage.sql.exec("UPDATE approvals SET deferred_lease = ? WHERE id = ?", new Date(Date.now() - what.leaseMinutesAgo * 6e4).toISOString(), id);
    return this.get(id);
  }
};
var DEFERRED_STALE_MS = 15 * 6e4;
var isKernelScope = (scope) => scope.startsWith("kernel.");
var PENDING_LIMIT_ERROR = "pending-limit";
var approvalQueue = (env) => env.APPROVAL_QUEUE.getByName("workspace");
function mayDecide(user, a) {
  if (user.role === "owner") return true;
  if (user.role === "marketer" && MARKETER_SCOPES.includes(a.scope)) return true;
  return a.scope === "approvals.request" && a.approver?.userId === user.id;
}
var AUTOMATION_SCOPE = "kernel.automation";
var CAMPAIGN_SCOPE = "kernel.campaign";
var MARKETER_SCOPES = ["notify.contact", AUTOMATION_SCOPE, CAMPAIGN_SCOPE];
var CORE_REQUESTER = "core";
var requestedBy = (user, a) => a.requestedBy?.userId === user.id;
var ranBy = (user, a) => a.runBy?.userId === user.id;
var mayRead = (user, a) => mayDecide(user, a) || requestedBy(user, a) || ranBy(user, a);
var LIST_LIMIT = 200;
async function decidableApprovals(env, user, filter = {}) {
  const notOwner = user.role === "marketer" ? { decider: { userId: user.id, scopes: [...MARKETER_SCOPES] } } : { approver: user.id };
  const rows = await approvalQueue(env).list({ ...filter, newestFirst: true, limit: LIST_LIMIT, ...user.role !== "owner" ? notOwner : {} });
  return rows.filter((a) => mayDecide(user, a));
}
async function requestedApprovals(env, user, filter = {}) {
  const rows = await approvalQueue(env).list({ ...filter, newestFirst: true, limit: LIST_LIMIT, requester: user.id });
  return rows.filter((a) => requestedBy(user, a) || ranBy(user, a));
}
async function readableApprovals(env, user, filter = {}) {
  const out = await decidableApprovals(env, user, filter);
  const seen = new Set(out.map((a) => a.approvalId));
  for (const a of await requestedApprovals(env, user, filter)) if (!seen.has(a.approvalId)) out.push(a);
  out.sort((x, y) => x.createdAt < y.createdAt ? 1 : x.createdAt > y.createdAt ? -1 : x.approvalId < y.approvalId ? 1 : -1);
  return out.slice(0, LIST_LIMIT);
}
var FAILED_REASON = "The approved action did not complete.";
function failureOf(a) {
  const v = a.result?.value;
  if (!v || typeof v !== "object" || v.ok !== false) return void 0;
  const reason = typeof v.reason === "string" ? v.reason : FAILED_REASON;
  const error = typeof v.error === "string" && v.error !== reason ? v.error : void 0;
  return { reason, ...error !== void 0 ? { detail: pluginText(error) } : {} };
}
async function shellPayload(env, a) {
  const req = a.request;
  switch (a.scope) {
    case "notify.contact": {
      const s = req;
      return { kind: "contact_message", message: s.message, recipient: s.recipient, purpose: s.purpose ?? { kind: "marketing" }, consent: s.consent ?? null, ...s.template ? { template: s.template } : {}, ...s.footer ? { footer: s.footer } : {}, ...s.automation ? { automation: s.automation } : {} };
    }
    case AUTOMATION_SCOPE:
      return automationPayload(env, a);
    case CAMPAIGN_SCOPE:
      return campaignPayload(env, a);
    case "http.write":
      return { kind: "http_send", request: req };
    case "approvals.request":
      return { kind: "request", title: req.title, items: req.items };
    case "kernel.install":
      return {
        kind: "plugin_install",
        next: req.bundle,
        ...a.state === "pending" ? await keptDataView(env, a.plugin, req.keptData, req.bundle) : req.keptData ? { keptData: { choice: req.keptData } } : {}
      };
    case UNINSTALL_SCOPE:
      return uninstallPayload(env, a);
    case "kernel.upgrade": {
      const installed = await plugins(env, a.plugin).installed();
      const rb = req.rollback;
      const affected = await affectedPages(env, a.plugin, installed?.bundle, req.bundle);
      return {
        kind: "plugin_upgrade",
        installed: installed?.bundle ?? {},
        next: req.bundle,
        ...rb ? { rollback: { restoredVersion: rb.restoredVersion, fromVersion: rb.fromVersion, newerMigrations: rb.newerMigrations } } : {},
        ...affected.length ? { affectedPages: affected } : {}
      };
    }
    // Issue #76: the page exactly as it will be served, the page live at that
    // path now, the forms, links and images (docs/public.md section 6).
    case PUBLISH_SCOPE:
      return pagePayload(env, a.approvalId, a.plugin, req.page);
    default:
      return { kind: `unknown:${a.scope}` };
  }
}
async function toShell(env, a, viewer, opts = {}) {
  const lookups = opts.lookups ?? shellLookups();
  let payload = opts.summary && a.scope === PUBLISH_SCOPE ? pageSummary(a) : await shellPayload(env, a);
  const { plugin, requester, runner } = await shellPeople(env, a, viewer, lookups);
  if (a.scope === PUBLISH_SCOPE && viewer?.role !== void 0 && viewer.role !== "owner" && Array.isArray(payload.forms)) {
    payload = { ...payload, forms: payload.forms.map((f) => ({ id: f.id })) };
  }
  const approval = {
    approvalId: a.approvalId,
    state: a.state,
    scope: isKernelScope(a.scope) ? null : a.scope,
    plugin,
    createdAt: a.createdAt,
    expiresAt: a.expiresAt,
    ...a.decidedAt ? { decidedAt: a.decidedAt } : {},
    ...a.decidedBy ? { decidedBy: a.decidedBy } : {},
    ...a.comment ? { comment: a.comment.text } : {},
    ...requester ? { requestedBy: requester } : {},
    ...runner ? { runBy: runner } : {},
    payload,
    ...failureOf(a) ? { failure: failureOf(a) } : {},
    ...a.deferredUntil ? { deferredUntil: a.deferredUntil } : {},
    ...a.withdrawnReason ? { withdrawnReason: a.withdrawnReason } : {}
  };
  return { approval, digest: await payloadDigest(payload) };
}
async function stillGranted(env, a) {
  const manifest = await plugins(env, a.plugin).manifest();
  if (!manifest) throw new Error(`plugin ${a.plugin} is not installed`);
  if (!effectiveScopes(manifest.scopes).includes(a.scope)) throw new Error(`plugin ${a.plugin} no longer holds ${a.scope}; nothing was performed`);
  return manifest;
}
var PerformFailure = class extends Error {
};
var PERFORMERS = {
  "kernel.install": async (env, a) => {
    const { bundle, keptData } = a.request;
    await withdrawLeftovers(env, a.plugin);
    return plugins(env, a.plugin).install(bundle, { mode: "install", consent: true, ...keptData ? { keptData } : {} });
  },
  "kernel.upgrade": async (env, a) => {
    const { bundle, fromHash, rollback } = a.request;
    const r = await plugins(env, a.plugin).install(bundle, { mode: "upgrade", consent: true, fromHash, ...rollback?.codeMigrations ? { codeMigrations: rollback.codeMigrations } : {} });
    if (r.ok === true) {
      try {
        await endChangedAutomations(env, a.plugin);
      } catch (err) {
        console.error(`could not end the changed automations of ${a.plugin}: ${errorMessage(err)}`);
      }
    }
    return r;
  },
  // Issue #167: turns the automation on with the stored cap and end date.
  [AUTOMATION_SCOPE]: async (env, a) => performAutomation(env, a),
  // Issue #160: starts the campaign; the cron sends to its frozen list.
  [CAMPAIGN_SCOPE]: async (env, a) => performCampaign(env, a),
  // Sends through an outbound channel to the recipient stored in the ticket.
  // No real provider is connected yet (notify.ts).
  "notify.contact": async (env, a) => {
    const manifest = await stillGranted(env, a);
    return deliverContactMessage(env, a.plugin, a.approvalId, a.request, manifest);
  },
  // Sends exactly the stored (already normalized) request, after checking it
  // against the plugin's current manifest: scope, host and credential.
  "http.write": async (env, a) => {
    const manifest = await stillGranted(env, a);
    const { purpose: _purpose, ...stored } = a.request;
    const limit = gatewayTimeoutMs(env);
    try {
      const res = await gatewayFetch(env, a.plugin, manifest.http ?? null, stored, stored, limit);
      if (res.status >= 400) {
        const host = (() => {
          try {
            return new URL(stored.url).host;
          } catch {
            return "the other service";
          }
        })();
        const reason = `${host} answered ${res.status}. The request reached it but was not accepted; check there before asking again.`;
        return { ok: false, error: reason, reason, ...res };
      }
      return { ok: true, ...res };
    } catch (err) {
      if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
        const host = (() => {
          try {
            return new URL(stored.url).host;
          } catch {
            return "the other service";
          }
        })();
        throw new PerformFailure(`${host} did not answer within ${limit / 1e3} seconds. The request may still have reached it, so check there before asking again.`);
      }
      throw err;
    }
  },
  // Issue #166: stops the plugin, withdraws its tickets, takes its pages
  // down, ends its runs; keeps or deletes its database (uninstall.ts).
  [UNINSTALL_SCOPE]: async (env, a) => performUninstall(env, a),
  // The decision is the outcome; there is nothing to perform.
  "approvals.request": async () => ({ ok: true }),
  // Issue #76: the ticket's own serialized page becomes the live version at
  // its path, after the store checks run again (pages.ts publishFromTicket).
  [PUBLISH_SCOPE]: async (env, a) => {
    if (a.plugin !== "core") await stillGranted(env, a);
    const r = await publishFromTicket(env, a.plugin, a.approvalId, a.request.page, a.decidedBy ?? { userId: "unknown" });
    if (!r.ok) throw new PerformFailure(`The page was not published: ${r.problems.map((p) => p.message).join(" ")}`);
    return r;
  }
};
var FAILURE_NOTICE_QUIET_MS = 10 * 6e4;
var failureTitle = (plugin) => plugin === CORE_REQUESTER ? "An approved sign-off did not go through" : `An approved action of plugin ${plugin} did not go through`;
async function failureNoticeSentRecently(env, plugin) {
  try {
    const db = await database(env);
    const since = new Date(Date.now() - FAILURE_NOTICE_QUIET_MS).toISOString();
    return await db.prepare("SELECT 1 FROM notifications WHERE source = 'core' AND title = ? AND created_at > ? LIMIT 1").bind(failureTitle(plugin), since).first() !== null;
  } catch (err) {
    console.error(`could not read the failure throttle of plugin ${plugin}: ${errorMessage(err)}`);
    return false;
  }
}
async function notifyFailure(env, a, by, reason) {
  try {
    const owners = (await listUsers(env, { roles: ["owner"] })).filter((u) => u.active).map((u) => u.id);
    const approver = await getUser(env, by.userId);
    const involved = [];
    for (const id of [a.runBy?.userId, a.requestedBy?.userId]) {
      if (!id) continue;
      const u = await getUser(env, id);
      if (u && u.active) involved.push(u.id);
    }
    const to = [.../* @__PURE__ */ new Set([...approver && approver.active ? [approver.id] : [], ...owners, ...involved])];
    const who = a.plugin === CORE_REQUESTER ? "a sign-off a workspace user asked for" : `plugin ${a.plugin}`;
    await notifyUsers(env, "core", to, {
      title: failureTitle(a.plugin),
      body: `Sign-off ${a.approvalId} (${a.scope}) from ${who} was approved, but it did not go through: ${reason} Nothing will retry it; it needs a new sign-off. Further failures of the same plugin in the next 10 minutes are only in the inbox and the plugin's log.`,
      link: "#/approvals/all"
    });
  } catch (err) {
    console.error(`could not notify about the failure of approval ${a.approvalId}: ${errorMessage(err)}`);
  }
}
async function signalTicket(env, id) {
  try {
    await (await env.TICKETS.get(id)).sendEvent({ type: "decided", payload: {} });
  } catch (err) {
    console.error(`could not signal the workflow of approval ${id}: ${errorMessage(err)}`);
  }
}
async function decideApproval(env, id, decision, by, comment) {
  const queue = approvalQueue(env);
  const { changed, approval } = await queue.decide(id, decision, { userId: by.userId }, comment);
  if (!approval) return { status: 404, approval: null };
  if (!changed) return { status: 409, approval };
  if (decision !== "approved") {
    await signalTicket(env, id);
    return { status: 200, approval };
  }
  return { status: 200, approval: await performApproved(env, approval, by) };
}
async function performApproved(env, approval, by) {
  const queue = approvalQueue(env);
  const id = approval.approvalId;
  let value;
  try {
    const perform = PERFORMERS[approval.scope];
    value = perform ? await perform(env, approval) : { ok: false, error: `no performer for ${approval.scope}` };
  } catch (err) {
    if (err instanceof SendDeferred) {
      const waiting = await queue.defer(id, err.until);
      try {
        await pluginLog(env, approval.plugin, "approval.deferred", `Sign-off ${id} was approved. ${deferredText(err.until, err.limit)}`, { approvalId: id, scope: approval.scope, until: err.until });
      } catch (logErr) {
        console.error(`could not log the deferral of approval ${id}: ${errorMessage(logErr)}`);
      }
      return waiting;
    }
    const msg = errorMessage(err);
    value = err instanceof PerformFailure ? { ok: false, error: msg, reason: msg } : { ok: false, error: msg.length > 300 ? `${msg.slice(0, 300)} [cut]` : msg };
  }
  if (value && typeof value === "object" && value.ok === false && typeof value.error === "string") {
    const e = value.error;
    if (e.length > 300) value = { ...value, error: `${e.slice(0, 300)} [cut]` };
  }
  const failed3 = failureOf({ ...approval, result: { kind: "untrusted_data", value, source: "plugin" } });
  if (failed3) {
    const quiet = await failureNoticeSentRecently(env, approval.plugin);
    try {
      await pluginLog(env, approval.plugin, "approval.failed", `Sign-off ${id} was approved, but it did not go through: ${failed3.reason}`, { approvalId: id, scope: approval.scope, ...failed3.detail ? { error: failed3.detail } : {} });
    } catch (err) {
      console.error(`could not log the failure of approval ${id}: ${errorMessage(err)}`);
    }
    if (!quiet) await notifyFailure(env, approval, by, failed3.reason);
  }
  const result = { kind: "untrusted_data", value, source: approval.scope === "http.write" ? "http" : "plugin" };
  const done = await queue.setResult(id, result);
  await signalTicket(env, id);
  return done;
}
var DEFERRED_STOPPED_REASON = "The run sending this approved message stopped before it finished, so it may have been sent. It is not sent again; check before asking again.";
var DEFERRED_EXPIRED_REASON = "Its 30-day life ended while it waited for the daily sending limit. Nothing was sent.";
var DEFERRED_CONTACT_DELETED_REASON = "The contact was deleted on request before this message went out. Nothing was sent.";
var deferredFailure = (reason) => ({ kind: "untrusted_data", value: { ok: false, error: reason, reason }, source: "plugin" });
async function logDeferredEnd(env, a, reason) {
  try {
    await pluginLog(env, a.plugin, "approval.failed", `Sign-off ${a.approvalId} was approved, but it did not go through: ${reason}`, { approvalId: a.approvalId, scope: a.scope });
  } catch (err) {
    console.error(`could not log the end of waiting approval ${a.approvalId}: ${errorMessage(err)}`);
  }
}
var DEFERRED_PER_RUN = 50;
var DEFERRED_RUN_MS = 5e4;
async function sendDeferredApprovals(env) {
  const queue = approvalQueue(env);
  const stale = await queue.endStaleDeferred(deferredFailure(DEFERRED_STOPPED_REASON));
  for (const a of stale) {
    await logDeferredEnd(env, a, DEFERRED_STOPPED_REASON);
    await signalTicket(env, a.approvalId);
  }
  const start = Date.now();
  let sent = 0;
  for (let i = 0; i < DEFERRED_PER_RUN && Date.now() - start < DEFERRED_RUN_MS; i++) {
    const a = await queue.claimDeferred();
    if (!a) break;
    const after = await performApproved(env, a, a.decidedBy ?? { userId: "unknown" });
    if (after?.deferredUntil) return { sent, waiting: 1, stopped: stale.length };
    sent++;
  }
  return { sent, waiting: 0, stopped: stale.length };
}
async function endExpiredDeferred(env, a) {
  const ended = await approvalQueue(env).endExpiredDeferred(a.approvalId, deferredFailure(DEFERRED_EXPIRED_REASON));
  if (ended) await logDeferredEnd(env, a, DEFERRED_EXPIRED_REASON);
  return ended;
}

export {
  declaredFields,
  getOwnFields,
  setOwnFields,
  contactFieldsViews,
  contactFieldsView,
  wrapFieldView,
  clearLeftoverFields,
  deleteFieldValuesOf,
  shellLookups,
  SEND_SCOPES,
  SendingInputError,
  sendingSettings,
  limitChanges,
  setSendingSettings,
  pendingCapText,
  noticePendingCap,
  sentToday,
  purgeSendCounters,
  prepareContactMessage,
  eventEntry,
  requestAutomation,
  listAutomations,
  changeAutomationState,
  coverage,
  sendUnderAutomation,
  RECIPIENTS_PAGE,
  createCampaign,
  sendCampaign,
  CAMPAIGN_RUN_MS,
  stopCampaign,
  sendCampaigns,
  listCampaigns,
  getCampaign,
  campaignRecipients,
  DeletionError,
  deleteContact,
  listDeletions,
  TicketWorkflow,
  PluginWorkflow,
  startRun,
  runStatus,
  cancelRun,
  EventWorkflow,
  runCrons,
  isKeptChoice,
  requestUninstall,
  withdrawLeftovers,
  deleteKeptData,
  DEFAULT_EXPIRY_MS,
  toStatus,
  ApprovalQueue,
  isKernelScope,
  PENDING_LIMIT_ERROR,
  approvalQueue,
  mayDecide,
  AUTOMATION_SCOPE,
  CAMPAIGN_SCOPE,
  MARKETER_SCOPES,
  CORE_REQUESTER,
  requestedBy,
  ranBy,
  mayRead,
  decidableApprovals,
  requestedApprovals,
  readableApprovals,
  shellPayload,
  toShell,
  FAILURE_NOTICE_QUIET_MS,
  signalTicket,
  decideApproval,
  DEFERRED_STOPPED_REASON,
  DEFERRED_EXPIRED_REASON,
  DEFERRED_CONTACT_DELETED_REASON,
  deferredFailure,
  DEFERRED_PER_RUN,
  sendDeferredApprovals,
  endExpiredDeferred
};
