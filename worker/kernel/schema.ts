// The kernel's D1 schema: identity, vault, the business graph and the plugin
// registry. One source for tests and production: the kernel applies these
// migrations itself, in order, the first time an isolate touches the
// database. Each migration is one transaction, statements are IF NOT EXISTS
// where SQLite allows it, and the record in _kernel_migrations is written
// with INSERT OR IGNORE. Two isolates starting at once cannot apply a
// migration twice: where a statement cannot be idempotent (ADD COLUMN), the
// loser's transaction rolls back and migrate() finds the migration recorded.
//
// Append only: never edit a migration that has shipped, add a new one.
import type { KernelEnv } from "./env.ts";

export const KERNEL_MIGRATIONS: { name: string; statements: string[] }[] = [
  {
    name: "0001_identity",
    statements: [
      `CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('owner', 'marketer', 'staff')),
        pw_hash TEXT,
        pw_salt TEXT,
        pw_iterations INTEGER,
        invite_hash TEXT UNIQUE,
        invite_expires_at TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users (id),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id)`,
    ],
  },
  {
    name: "0002_vault",
    statements: [
      `CREATE TABLE IF NOT EXISTS vault (
        plugin TEXT NOT NULL,
        name TEXT NOT NULL,
        iv TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        key_version INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        PRIMARY KEY (plugin, name)
      )`,
    ],
  },
  {
    name: "0003_business_graph",
    statements: [
      `CREATE TABLE IF NOT EXISTS companies (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        domain TEXT UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS contacts (
        id TEXT PRIMARY KEY,
        name TEXT,
        email TEXT UNIQUE,
        phone TEXT UNIQUE,
        notes TEXT,
        tags TEXT NOT NULL DEFAULT '[]',
        company_id TEXT REFERENCES companies (id),
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS deals (
        id TEXT PRIMARY KEY,
        contact_id TEXT NOT NULL REFERENCES contacts (id),
        title TEXT NOT NULL,
        stage TEXT NOT NULL,
        amount INTEGER,
        currency TEXT,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS deals_contact ON deals (contact_id, updated_at)`,
      // The one chronological activity timeline. Append only: the kernel has
      // no code that updates or deletes a row, except the deletion of a
      // contact on an Owner's request (issue #163, deletion.ts).
      `CREATE TABLE IF NOT EXISTS timeline (
        id TEXT PRIMARY KEY,
        contact_id TEXT NOT NULL REFERENCES contacts (id),
        source TEXT NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        data TEXT,
        at TEXT NOT NULL,
        seq INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS timeline_contact ON timeline (contact_id, at, seq)`,
    ],
  },
  {
    name: "0004_plugin_registry",
    statements: [
      // A read copy of what each PluginSupervisor holds, so the kernel can
      // list installed plugins (shell, event fan-out, cron). The supervisor
      // Durable Object stays the source of truth.
      `CREATE TABLE IF NOT EXISTS plugins (
        name TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        version TEXT NOT NULL,
        manifest TEXT NOT NULL,
        installed_at TEXT NOT NULL
      )`,
    ],
  },
  {
    name: "0005_events_workflows_notify",
    statements: [
      // In-app notifications to workspace users (core.notify team).
      `CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users (id),
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        link TEXT,
        created_at TEXT NOT NULL,
        read_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS notifications_user ON notifications (user_id, created_at)`,
      // Every event emitted by a plugin or the core.
      // Every event emitted by a plugin or the core, with its causation:
      // `root_id` is the first event of the chain, `depth` the number of
      // handler hops before it, `chain` the plugins whose handlers are on the
      // path, `caused_by` the plugin whose call produced it (for rate limits),
      // `status` "delivering" or "cut" (not delivered, see events.ts).
      `CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        source TEXT NOT NULL,
        payload TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        root_id TEXT NOT NULL,
        depth INTEGER NOT NULL,
        chain TEXT NOT NULL,
        caused_by TEXT,
        status TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS events_caused_by ON events (caused_by, occurred_at)`,
      // A plain-English log per plugin of what the kernel did about it
      // (CLAUDE.md risk 1), starting with event chains the kernel cut.
      `CREATE TABLE IF NOT EXISTS plugin_log (
        id TEXT PRIMARY KEY,
        plugin TEXT NOT NULL,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        message TEXT NOT NULL,
        data TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS plugin_log_plugin ON plugin_log (plugin, at)`,
      // Plugin workflow runs. `phase` is the kernel's own record of where the
      // run is parked, because the local runtime reports "running" for a
      // parked instance (docs/spike.md, issue #10).
      `CREATE TABLE IF NOT EXISTS workflow_runs (
        instance_id TEXT PRIMARY KEY,
        plugin TEXT NOT NULL,
        workflow TEXT NOT NULL,
        phase TEXT NOT NULL,
        outcome TEXT,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS workflow_runs_plugin ON workflow_runs (plugin, started_at)`,
      // Files a person uploads so a plugin can ask for sign-off on them
      // (approval items of kind "asset"). Served same-origin from
      // /api/assets/:id. (Replaced by 0039_media: files in R2.)
      `CREATE TABLE IF NOT EXISTS assets (
        id TEXT PRIMARY KEY,
        content_type TEXT NOT NULL,
        bytes BLOB NOT NULL,
        size INTEGER NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
    ],
  },
  {
    // Issue #7: tokens for the MCP endpoint (/mcp). An Owner creates one for
    // a workspace user; the token is shown once and only its SHA-256 is
    // stored. Revoking keeps the row (revoked_at) so the list shows it.
    name: "0006_mcp_tokens",
    statements: [
      `CREATE TABLE IF NOT EXISTS mcp_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users (id),
        token_hash TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS mcp_tokens_user ON mcp_tokens (user_id)`,
    ],
  },
  {
    // Issue #27: live plugin previews per user, and every preview code load
    // in the last hour, for the caps in preview-cap.ts.
    name: "0007_previews",
    statements: [
      `CREATE TABLE IF NOT EXISTS previews (
        id TEXT PRIMARY KEY,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS previews_user ON previews (created_by, expires_at)`,
      `CREATE TABLE IF NOT EXISTS preview_loads (
        id TEXT PRIMARY KEY,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS preview_loads_user ON preview_loads (created_by, created_at)`,
    ],
  },
  {
    // Issue #21: disabled users, the password hash algorithm per user (rows
    // with a password before this can only be PBKDF2-SHA256), the login rate
    // limit, and an index for purging expired sessions. ADD COLUMN has no IF
    // NOT EXISTS; migrate() handles two isolates racing on it.
    name: "0008_user_disable_login_limit",
    statements: [
      `ALTER TABLE users ADD COLUMN pw_algorithm TEXT`,
      `UPDATE users SET pw_algorithm = 'pbkdf2-sha256' WHERE pw_hash IS NOT NULL AND pw_algorithm IS NULL`,
      `ALTER TABLE users ADD COLUMN disabled_at TEXT`,
      `ALTER TABLE users ADD COLUMN disabled_by TEXT`,
      `CREATE INDEX IF NOT EXISTS sessions_expires ON sessions (expires_at)`,
      `CREATE TABLE IF NOT EXISTS login_attempts (
        id INTEGER PRIMARY KEY,
        key TEXT NOT NULL,
        at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS login_attempts_key ON login_attempts (key, at)`,
      `CREATE INDEX IF NOT EXISTS login_attempts_at ON login_attempts (at)`,
    ],
  },
  {
    // Issue #25: the plugin log is read by kind and pruned by age.
    name: "0009_plugin_log_indexes",
    statements: [
      `CREATE INDEX IF NOT EXISTS plugin_log_kind ON plugin_log (plugin, kind, at)`,
      `CREATE INDEX IF NOT EXISTS plugin_log_at ON plugin_log (at)`,
    ],
  },
  {
    // Issue #76 (docs/public.md sections 6 and 9a): the pages store, the
    // business identity settings and the one-hour draft previews. One live
    // page per path (`pages`); every approved version is kept in
    // `page_versions`, with who approved it and, once taken down, who
    // unpublished it. The kernel serves the stored `document`, never the
    // plugin's bytes.
    name: "0010_pages",
    statements: [
      `CREATE TABLE IF NOT EXISTS page_versions (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        plugin TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        fragment TEXT NOT NULL,
        css TEXT NOT NULL,
        document TEXT NOT NULL,
        style_hash TEXT NOT NULL,
        assets TEXT NOT NULL,
        forms TEXT NOT NULL,
        links TEXT NOT NULL,
        approval_id TEXT NOT NULL UNIQUE,
        approved_by TEXT NOT NULL,
        published_at TEXT NOT NULL,
        unpublished_at TEXT,
        unpublished_by TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS page_versions_path ON page_versions (path, published_at)`,
      `CREATE TABLE IF NOT EXISTS pages (
        path TEXT PRIMARY KEY,
        plugin TEXT NOT NULL,
        version_id TEXT NOT NULL REFERENCES page_versions (id),
        published_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS pages_plugin ON pages (plugin)`,
      `CREATE TABLE IF NOT EXISTS page_previews (
        id TEXT PRIMARY KEY,
        plugin TEXT NOT NULL,
        created_by TEXT,
        path TEXT NOT NULL,
        url TEXT NOT NULL,
        document TEXT NOT NULL,
        assets TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS page_previews_plugin ON page_previews (plugin, expires_at)`,
      `CREATE TABLE IF NOT EXISTS business_identity (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        name TEXT NOT NULL,
        address TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL
      )`,
    ],
  },
  {
    // Issue #78 (docs/public.md section 7): the public form endpoint.
    // - page_versions.form_snapshots: each placed form as the kernel rendered
    //   it into the stored document at publish (its declaration, that
    //   declaration's hash, the consent text and identity line shown).
    // - form_counters: fixed-window counters, one row per key and window,
    //   with that key's limit; `ends_at` (ms) lets the cron delete ended
    //   windows. Client keys hold a SHA-256 of the client IP, never the IP.
    // - consents: what a visitor agreed to, with the exact text shown.
    // - timeline.origin: "form" for entries the kernel wrote from a public
    //   form, so they come back as untrusted text with source "form".
    name: "0011_forms",
    statements: [
      `ALTER TABLE page_versions ADD COLUMN form_snapshots TEXT NOT NULL DEFAULT '[]'`,
      `ALTER TABLE timeline ADD COLUMN origin TEXT`,
      `CREATE TABLE IF NOT EXISTS form_counters (
        key TEXT NOT NULL,
        window_start INTEGER NOT NULL,
        lim INTEGER NOT NULL,
        n INTEGER NOT NULL,
        ends_at INTEGER NOT NULL,
        PRIMARY KEY (key, window_start)
      )`,
      `CREATE INDEX IF NOT EXISTS form_counters_ends ON form_counters (ends_at)`,
      `CREATE TABLE IF NOT EXISTS consents (
        id TEXT PRIMARY KEY,
        contact_id TEXT NOT NULL REFERENCES contacts (id),
        purpose TEXT NOT NULL,
        text TEXT NOT NULL,
        text_sha256 TEXT NOT NULL,
        method TEXT NOT NULL,
        plugin TEXT NOT NULL,
        form_id TEXT NOT NULL,
        page_path TEXT NOT NULL,
        page_version_id TEXT NOT NULL,
        given_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS consents_contact ON consents (contact_id, given_at)`,
    ],
  },
  {
    // Issue #97: the images the live pages use, one row per image and path,
    // with the SHA-256 recorded when that page was published. The public
    // router looks an image up here by key instead of reading the asset list
    // of every live page. Every change to `pages` rewrites its path's rows in
    // the same D1 batch (pages.ts liveAssetStatements), so the two always
    // agree. Filled here from the pages already live.
    name: "0012_live_page_assets",
    statements: [
      `CREATE TABLE IF NOT EXISTS live_page_assets (
        asset_id TEXT NOT NULL,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        PRIMARY KEY (asset_id, path)
      )`,
      `CREATE INDEX IF NOT EXISTS live_page_assets_path ON live_page_assets (path)`,
      `INSERT OR IGNORE INTO live_page_assets (asset_id, path, sha256)
        SELECT json_extract(j.value, '$.assetId'), p.path, json_extract(j.value, '$.sha256')
        FROM pages p JOIN page_versions v ON v.id = p.version_id JOIN json_each(v.assets) j`,
    ],
  },
  {
    // Issue #157 (consent.ts): consent per purpose and channel. One row per
    // consent given (express or implied) or withdrawn; `consents` keeps the
    // exact text a public form showed, under the same id. `state` is
    // "pending" for a form sign-up waiting for its confirmation (double
    // opt-in). Implied rows carry the plugin that wrote them (`source`), the
    // reason and the expiry the kernel set. The Owner's expiry periods are in
    // `consent_settings` (defaults in consent.ts when there is no row).
    // Every form consent recorded before this had no confirmation step; it is
    // carried over as active express email consent, the channel those forms
    // asked about.
    name: "0013_contact_consents",
    statements: [
      `CREATE TABLE IF NOT EXISTS contact_consents (
        id TEXT PRIMARY KEY,
        contact_id TEXT NOT NULL REFERENCES contacts (id),
        purpose TEXT NOT NULL,
        channel TEXT NOT NULL CHECK (channel IN ('email', 'sms')),
        basis TEXT NOT NULL CHECK (basis IN ('express', 'implied', 'withdrawn')),
        state TEXT NOT NULL CHECK (state IN ('active', 'pending')),
        reason TEXT,
        source TEXT NOT NULL,
        recorded_by TEXT,
        given_at TEXT NOT NULL,
        expires_at TEXT,
        confirmed_at TEXT,
        confirm_sent_at TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS contact_consents_key ON contact_consents (contact_id, purpose, channel)`,
      `INSERT OR IGNORE INTO contact_consents (id, contact_id, purpose, channel, basis, state, reason, source, given_at, created_at)
        SELECT k.id, k.contact_id, k.purpose, 'email', 'express', 'active', 'public form', k.plugin, k.given_at, k.given_at
        FROM consents k JOIN contacts c ON c.id = k.contact_id WHERE c.email IS NOT NULL`,
      `CREATE TABLE IF NOT EXISTS consent_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        implied_purchase_days INTEGER NOT NULL,
        implied_enquiry_days INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL
      )`,
    ],
  },
  {
    // Issue #166: the uninstalled plugins whose database is kept, a read
    // copy of each supervisor's own record, for the shell's Plugins screen.
    name: "0015_uninstall_kept_data",
    statements: [
      `CREATE TABLE IF NOT EXISTS kept_plugin_data (
        name TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        version TEXT NOT NULL,
        uninstalled_at TEXT NOT NULL,
        delete_after TEXT NOT NULL,
        uninstalled_by TEXT NOT NULL
      )`,
    ],
  },
  {
    // Issue #156 (email-channel.ts): the sender of every email the kernel
    // sends through Cloudflare Email Service, an Owner setting. One row; no
    // row means no from address, and every email is refused until there is.
    name: "0016_email_sender",
    statements: [
      `CREATE TABLE IF NOT EXISTS email_sender (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        from_address TEXT NOT NULL,
        from_name TEXT,
        reply_to TEXT,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL
      )`,
    ],
  },
  {
    // Issue #164 (send-limits.ts): the Owner's sending limits, one row
    // (defaults in send-limits.ts when there is none); every change to them,
    // so raising a limit is always on record; and the per-UTC-day counters of
    // messages sent, with the once-a-day notice markers.
    name: "0018_sending_limits",
    statements: [
      `CREATE TABLE IF NOT EXISTS sending_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        campaign_recipients INTEGER NOT NULL,
        daily_messages INTEGER NOT NULL,
        pending_per_plugin INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS sending_limit_changes (
        id TEXT PRIMARY KEY,
        at TEXT NOT NULL,
        by TEXT NOT NULL,
        setting TEXT NOT NULL,
        from_value INTEGER NOT NULL,
        to_value INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS sending_limit_changes_at ON sending_limit_changes (at)`,
      `CREATE TABLE IF NOT EXISTS send_counters (
        key TEXT NOT NULL,
        day INTEGER NOT NULL,
        n INTEGER NOT NULL,
        PRIMARY KEY (key, day)
      )`,
    ],
  },
  {
    // Issue #162: the suppression list (suppression.ts). One row per channel,
    // address and reason. `fingerprint` is an HMAC of the normalized address
    // under a key derived from VAULT_KEY, and every lookup goes by it;
    // `address` is the normalized address itself, shown to the Owner, and may
    // be cleared (a contact deletion, #163) without losing the entry. A
    // removal by the Owner is recorded, not deleted; a new event for the same
    // address and reason puts it back.
    name: "0017_suppressions",
    statements: [
      `CREATE TABLE IF NOT EXISTS suppressions (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL CHECK (channel IN ('email', 'sms')),
        fingerprint TEXT NOT NULL,
        address TEXT,
        reason TEXT NOT NULL CHECK (reason IN ('hard_bounce', 'complaint', 'stop')),
        source TEXT NOT NULL,
        created_at TEXT NOT NULL,
        removed_at TEXT,
        removed_by TEXT,
        UNIQUE (channel, fingerprint, reason)
      )`,
      `CREATE INDEX IF NOT EXISTS suppressions_active ON suppressions (removed_at, created_at)`,
    ],
  },
  {
    // Issue #163 (deletion.ts): contact deletion on request.
    // - contact_deletions: one row per deletion, with no personal detail:
    //   who deleted, when, the event that told the plugins, and counts.
    // - contact_deletion_plugins: per deletion, each plugin that could hold
    //   the contact's data and whether it confirmed (handled the
    //   crm.contact.deleted event without an error).
    // - do_not_contact: a keyed one-way fingerprint (HMAC-SHA-256 under a key
    //   derived from VAULT_KEY) of each deleted email and phone. A contact
    //   holding a listed address gets no marketing message, whatever consent
    //   a later import or form records. Never the address itself.
    // This is the one place the kernel deletes timeline rows (docs/kernel.md
    // section 20); the timeline stays append only for every other caller.
    name: "0019_contact_deletion",
    statements: [
      `CREATE TABLE IF NOT EXISTS contact_deletions (
        id TEXT PRIMARY KEY,
        deleted_by TEXT NOT NULL,
        deleted_at TEXT NOT NULL,
        event_id TEXT,
        counts TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS contact_deletions_at ON contact_deletions (deleted_at)`,
      `CREATE TABLE IF NOT EXISTS contact_deletion_plugins (
        deletion_id TEXT NOT NULL REFERENCES contact_deletions (id),
        plugin TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('waiting', 'confirmed', 'failed', 'not_subscribed', 'kept_data')),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (deletion_id, plugin)
      )`,
      `CREATE TABLE IF NOT EXISTS do_not_contact (
        fingerprint TEXT PRIMARY KEY,
        channel TEXT NOT NULL CHECK (channel IN ('email', 'sms')),
        added_at TEXT NOT NULL
      )`,
    ],
  },
  {
    // Issue #183: phone numbers in full international form. One row: the
    // Owner's default country calling code ("1", "44"), NULL when none is set.
    // Stored rows are not rewritten (phone.ts).
    name: "0020_phone_settings",
    statements: [
      `CREATE TABLE IF NOT EXISTS phone_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        default_country_code TEXT,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL
      )`,
    ],
  },
  {
    // Issue #168 (contract 0.4, contact-fields.ts, docs/kernel.md section 22).
    // - contact_field_values: the values of the contact fields plugins
    //   declare (manifest contactFields), one row per contact, plugin and
    //   field, kept by the kernel so segments and templates can use them.
    //   text, choice and date (YYYY-MM-DD) values are in text_value; number
    //   and boolean (0 or 1) in num_value. `type` is the declared type when
    //   the value was written: a value whose type no longer matches the
    //   installed declaration is never read; it is kept (a rollback may
    //   bring it back) and deleted only with the plugin's data or the contact.
    // - contact_tags: one row per contact and tag, a copy of contacts.tags
    //   kept in step by crm.ts, so a segment can find contacts by tag through
    //   an index instead of reading every contact's JSON.
    name: "0021_contact_fields",
    statements: [
      `CREATE TABLE IF NOT EXISTS contact_field_values (
        contact_id TEXT NOT NULL REFERENCES contacts (id),
        plugin TEXT NOT NULL,
        field TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('text', 'number', 'boolean', 'date', 'choice')),
        text_value TEXT,
        num_value REAL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (contact_id, plugin, field)
      )`,
      `CREATE INDEX IF NOT EXISTS contact_field_values_text ON contact_field_values (plugin, field, text_value)`,
      `CREATE INDEX IF NOT EXISTS contact_field_values_num ON contact_field_values (plugin, field, num_value)`,
      `CREATE TABLE IF NOT EXISTS contact_tags (
        contact_id TEXT NOT NULL REFERENCES contacts (id),
        tag TEXT NOT NULL,
        PRIMARY KEY (contact_id, tag)
      )`,
      `CREATE INDEX IF NOT EXISTS contact_tags_tag ON contact_tags (tag, contact_id)`,
      `INSERT OR IGNORE INTO contact_tags (contact_id, tag) SELECT c.id, j.value FROM contacts c, json_each(c.tags) j WHERE j.type = 'text'`,
    ],
  },
  {
    // Issue #167 (automations.ts): automations turned on by an approval.
    // - automations: one row per approval that turned one on, keyed by that
    //   ticket's id, with the definition it covers (canonical JSON, compared
    //   with the installed manifest's at every send), the daily cap and the
    //   end date the approver saw, and its state. At most one row per plugin
    //   and automation is active or paused; a new approval stops the old one.
    // - automation_sends: one row per message a covered call step tried to
    //   send, so a run step sends each message to one contact at most once and
    //   the daily cap is counted (`counted` = 1 while the row holds a place
    //   for its UTC day).
    name: "0023_automations",
    statements: [
      `CREATE TABLE IF NOT EXISTS automations (
        id TEXT PRIMARY KEY,
        plugin TEXT NOT NULL,
        name TEXT NOT NULL,
        definition TEXT NOT NULL,
        daily_cap INTEGER NOT NULL,
        ends_at TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'stopped', 'ended')),
        requested_by TEXT,
        approved_by TEXT NOT NULL,
        approved_at TEXT NOT NULL,
        changed_at TEXT,
        changed_by TEXT,
        reason TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS automations_plugin ON automations (plugin, name, state)`,
      `CREATE TABLE IF NOT EXISTS automation_sends (
        id TEXT PRIMARY KEY,
        automation_id TEXT NOT NULL,
        day INTEGER NOT NULL,
        run_id TEXT NOT NULL,
        step INTEGER NOT NULL,
        message INTEGER NOT NULL,
        contact_id TEXT NOT NULL,
        counted INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('sending', 'sent', 'not_sent', 'ticketed')),
        at TEXT NOT NULL,
        UNIQUE (automation_id, run_id, step, message)
      )`,
      `CREATE INDEX IF NOT EXISTS automation_sends_day ON automation_sends (automation_id, day, counted)`,
    ],
  },
  {
    // Issue #189 (do-not-contact.ts): an Owner may remove an address from the
    // do-not-contact list. The entry leaves do_not_contact; this table keeps
    // the record: who, when and the fingerprint, never the address.
    name: "0024_do_not_contact_removals",
    statements: [
      `CREATE TABLE IF NOT EXISTS do_not_contact_removals (
        id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        channel TEXT NOT NULL CHECK (channel IN ('email', 'sms')),
        listed_at TEXT NOT NULL,
        removed_by TEXT NOT NULL,
        removed_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS do_not_contact_removals_at ON do_not_contact_removals (removed_at)`,
    ],
  },
  {
    // Issue #158 (contract 0.4, segments.ts, docs/kernel.md section 24).
    // - segments: saved filters over contacts. `rule` is the checked rule as
    //   JSON (src/shell/segment-rule.ts): tags, plugin field values, timeline
    //   kinds and a consent channel, never an address or a name. `plugin` is
    //   the plugin that made it, null for a workspace user. No membership is
    //   stored: a segment is evaluated when it is read.
    // - timeline_contact_kind: a segment's event clause looks for one kind of
    //   entry from one source on each contact.
    name: "0025_segments",
    statements: [
      `CREATE TABLE IF NOT EXISTS segments (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        rule TEXT NOT NULL,
        plugin TEXT,
        created_by TEXT,
        updated_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS segments_plugin ON segments (plugin)`,
      `CREATE INDEX IF NOT EXISTS timeline_contact_kind ON timeline (contact_id, source, kind, at)`,
    ],
  },
  {
    // Issue #155 (providers.ts): the provider plugin an Owner picked per
    // channel, and the SMS sender it sends as. No row: the kernel's default
    // (Cloudflare Email Service for email when bound, nothing for SMS).
    name: "0026_channel_providers",
    statements: [
      `CREATE TABLE IF NOT EXISTS channel_providers (
        channel TEXT PRIMARY KEY CHECK (channel IN ('email', 'sms')),
        plugin TEXT NOT NULL,
        sender TEXT,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL
      )`,
    ],
  },
  {
    // Issue #160 (contract 0.4, campaigns.ts, docs/kernel.md section 26): a
    // message to a segment with one sign-off.
    // - campaigns: one row per campaign, the message as written (template
    //   text with kernel blanks only), the segment's rule as it was, the
    //   state and who approved or stopped it. No contact data.
    // - campaign_recipients: the frozen list, written once when the ticket
    //   is made (each contact's id, the address and name the approver saw),
    //   and each recipient's outcome. Rows are only ever removed (a contact
    //   deleted on request, a campaign that was not approved), never added,
    //   so the list can only shrink.
    name: "0028_campaigns",
    statements: [
      `CREATE TABLE IF NOT EXISTS campaigns (
        id TEXT PRIMARY KEY,
        approval_id TEXT,
        name TEXT NOT NULL,
        segment_id TEXT,
        channel TEXT NOT NULL CHECK (channel IN ('email', 'sms')),
        subject TEXT,
        body TEXT NOT NULL,
        open_tracking INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL CHECK (state IN ('pending', 'sending', 'done', 'stopped', 'rejected', 'expired', 'withdrawn', 'failed')),
        reason TEXT,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        approved_by TEXT,
        approved_at TEXT,
        stopped_by TEXT,
        finished_at TEXT,
        waiting_until TEXT,
        failure_noticed INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE INDEX IF NOT EXISTS campaigns_state ON campaigns (state, approved_at)`,
      `CREATE INDEX IF NOT EXISTS campaigns_approval ON campaigns (approval_id)`,
      `CREATE TABLE IF NOT EXISTS campaign_recipients (
        campaign_id TEXT NOT NULL,
        contact_id TEXT NOT NULL,
        address TEXT NOT NULL,
        name TEXT,
        status TEXT NOT NULL CHECK (status IN ('queued', 'sending', 'sent', 'skipped', 'failed', 'unknown', 'cancelled')),
        reason TEXT,
        lease TEXT,
        provider_ref TEXT,
        at TEXT,
        PRIMARY KEY (campaign_id, contact_id)
      )`,
      `CREATE INDEX IF NOT EXISTS campaign_recipients_status ON campaign_recipients (campaign_id, status, contact_id)`,
      `CREATE INDEX IF NOT EXISTS campaign_recipients_contact ON campaign_recipients (contact_id)`,
    ],
  },
  {
    // Issue #194 (automations.ts, docs/kernel.md section 23): an event can be
    // delivered twice, and each delivery starts its own run. `event_id` is the
    // triggering event of the run ('' for a run not started by an event, or
    // started before this version); at most one covered send per automation
    // approval, declared message, contact and event.
    name: "0029_automation_sends_event",
    statements: [
      `ALTER TABLE automation_sends ADD COLUMN event_id TEXT NOT NULL DEFAULT ''`,
      `CREATE UNIQUE INDEX IF NOT EXISTS automation_sends_event ON automation_sends (automation_id, message, contact_id, event_id) WHERE event_id <> ''`,
    ],
  },
  {
    // The store (store.ts, docs/store.md): every thing of every kind in one
    // table, the ids its link fields hold in another. Segments move in with
    // their ids (the old table stays, unread). Each campaign becomes a
    // campaign thing with its id; the campaigns row stays as the send's
    // record and points at it (thing_id), and gains the HTML part a
    // template campaign sends.
    name: "0030_store",
    statements: [
      `CREATE TABLE IF NOT EXISTS things (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        data TEXT NOT NULL,
        created_by TEXT,
        created_at TEXT NOT NULL,
        updated_by TEXT,
        updated_at TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1
      )`,
      `CREATE INDEX IF NOT EXISTS things_kind_name ON things (kind, name)`,
      `CREATE INDEX IF NOT EXISTS things_kind_owner ON things (kind, owner)`,
      `CREATE INDEX IF NOT EXISTS things_kind_updated ON things (kind, updated_at)`,
      `CREATE TABLE IF NOT EXISTS thing_links (
        from_id TEXT NOT NULL,
        field TEXT NOT NULL,
        to_id TEXT NOT NULL,
        PRIMARY KEY (from_id, field, to_id)
      )`,
      `CREATE INDEX IF NOT EXISTS thing_links_to ON thing_links (to_id)`,
      `INSERT OR IGNORE INTO things (id, kind, owner, name, data, created_by, created_at, updated_by, updated_at, revision)
       SELECT id, 'segment', COALESCE(plugin, 'core'), name, json_object('rule', json(rule)), created_by, created_at, updated_by, updated_at, 1 FROM segments`,
      `ALTER TABLE campaigns ADD COLUMN thing_id TEXT`,
      `ALTER TABLE campaigns ADD COLUMN html TEXT`,
      `INSERT OR IGNORE INTO things (id, kind, owner, name, data, created_by, created_at, updated_by, updated_at, revision)
       SELECT id, 'campaign', 'core', name,
         json_object('channel', channel, 'segment', segment_id, 'subject', subject, 'body', body, 'openTracking', json(CASE open_tracking WHEN 1 THEN 'true' ELSE 'false' END)),
         created_by, created_at, created_by, created_at, 1 FROM campaigns`,
      `INSERT OR IGNORE INTO thing_links (from_id, field, to_id) SELECT id, 'segment', segment_id FROM campaigns WHERE segment_id IS NOT NULL`,
      `UPDATE campaigns SET thing_id = id WHERE thing_id IS NULL`,
      `CREATE INDEX IF NOT EXISTS campaigns_thing ON campaigns (thing_id)`,
    ],
  },
  {
    // Issue #234 (docs/store.md section 6): the images of approved email
    // campaigns, public at /_os/a/<id> from approval on (public-site.ts),
    // with the SHA-256 of the bytes the approver saw. Never removed: an
    // email is read long after it is sent. (Replaced by 0039_media.)
    name: "0031_email_assets",
    statements: [
      `CREATE TABLE IF NOT EXISTS email_assets (
        asset_id TEXT PRIMARY KEY,
        sha256 TEXT NOT NULL,
        campaign_id TEXT NOT NULL,
        published_at TEXT NOT NULL
      )`,
    ],
  },
  {
    // Contract 0.6 (docs/contract.md, "What 0.6 removed"): the tables of the
    // model the store replaced. Draft page previews (PAGES.check), segments
    // kept outside the store (0030 copied them into things), and manifest
    // automations with their sends. No data is kept.
    name: "0032_drop_old_model",
    statements: [
      `DROP TABLE IF EXISTS page_previews`,
      `DROP TABLE IF EXISTS segments`,
      `DROP TABLE IF EXISTS automation_sends`,
      `DROP TABLE IF EXISTS automations`,
    ],
  },
  {
    // The slim core (docs/kernel.md): every kind of thing comes from a
    // plugin, and the gate's three verbs replace campaigns, the page and
    // form things, provider plugins and deals. No data is kept. Email is the
    // only channel: the consent, suppression and do-not-contact tables are
    // made again for it, and the default phone country goes. Companies go
    // too (nothing used them).
    // - sends and send_recipients: one email to a frozen list (gate.send),
    //   or one email a standing rule sent for one event (rule_id, event_id,
    //   at most once per rule and event).
    // - send_rules: standing rules (gate.send's rule), active once approved.
    // - published_pages: the live page at each path (gate.publish), the
    //   document exactly as approved.
    // - public_assets: uploaded images an approved page or email links at
    //   /_os/a/<id>; they stay public. (Replaced by 0039_media: public_files.)
    name: "0033_slim_core",
    statements: [
      `DROP TABLE IF EXISTS campaign_recipients`,
      `DROP TABLE IF EXISTS campaigns`,
      `DROP TABLE IF EXISTS email_assets`,
      `DROP TABLE IF EXISTS channel_providers`,
      `DROP TABLE IF EXISTS live_page_assets`,
      `DROP TABLE IF EXISTS pages`,
      `DROP TABLE IF EXISTS page_versions`,
      `DROP TABLE IF EXISTS deals`,
      `DROP TABLE IF EXISTS consent_settings`,
      `DROP TABLE IF EXISTS phone_settings`,
      `ALTER TABLE contacts DROP COLUMN company_id`,
      `DROP TABLE IF EXISTS companies`,
      `ALTER TABLE sending_settings RENAME COLUMN campaign_recipients TO send_recipients`,
      // Email is the only channel, and consent is express or withdrawn.
      `DROP TABLE IF EXISTS contact_consents`,
      `CREATE TABLE contact_consents (
        id TEXT PRIMARY KEY,
        contact_id TEXT NOT NULL REFERENCES contacts (id),
        purpose TEXT NOT NULL,
        channel TEXT NOT NULL CHECK (channel = 'email'),
        basis TEXT NOT NULL CHECK (basis IN ('express', 'withdrawn')),
        reason TEXT,
        source TEXT NOT NULL,
        recorded_by TEXT,
        given_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX contact_consents_key ON contact_consents (contact_id, purpose, channel)`,
      `DROP TABLE IF EXISTS suppressions`,
      `CREATE TABLE suppressions (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL CHECK (channel = 'email'),
        fingerprint TEXT NOT NULL,
        address TEXT,
        reason TEXT NOT NULL CHECK (reason IN ('hard_bounce', 'complaint')),
        source TEXT NOT NULL,
        created_at TEXT NOT NULL,
        removed_at TEXT,
        removed_by TEXT,
        UNIQUE (channel, fingerprint, reason)
      )`,
      `CREATE INDEX suppressions_active ON suppressions (removed_at, created_at)`,
      `DROP TABLE IF EXISTS do_not_contact`,
      `CREATE TABLE do_not_contact (
        fingerprint TEXT PRIMARY KEY,
        channel TEXT NOT NULL CHECK (channel = 'email'),
        added_at TEXT NOT NULL
      )`,
      `DROP TABLE IF EXISTS do_not_contact_removals`,
      `CREATE TABLE do_not_contact_removals (
        id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        channel TEXT NOT NULL CHECK (channel = 'email'),
        listed_at TEXT NOT NULL,
        removed_by TEXT NOT NULL,
        removed_at TEXT NOT NULL
      )`,
      `CREATE INDEX do_not_contact_removals_at ON do_not_contact_removals (removed_at)`,
      `DELETE FROM thing_links WHERE from_id IN (SELECT id FROM things WHERE instr(kind, '.') = 0)`,
      `DELETE FROM things WHERE instr(kind, '.') = 0`,
      `CREATE TABLE IF NOT EXISTS sends (
        id TEXT PRIMARY KEY,
        approval_id TEXT,
        plugin TEXT NOT NULL,
        rule_id TEXT,
        event_id TEXT,
        purpose TEXT NOT NULL CHECK (purpose IN ('marketing', 'transactional')),
        subject TEXT NOT NULL,
        html TEXT NOT NULL,
        text TEXT NOT NULL,
        business TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'sending', 'done', 'stopped', 'rejected', 'expired', 'withdrawn', 'failed')),
        reason TEXT,
        created_at TEXT NOT NULL,
        approved_at TEXT,
        finished_at TEXT,
        waiting_until TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS sends_state ON sends (state, approved_at)`,
      `CREATE INDEX IF NOT EXISTS sends_approval ON sends (approval_id)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS sends_rule_event ON sends (rule_id, event_id) WHERE rule_id IS NOT NULL`,
      `CREATE TABLE IF NOT EXISTS send_recipients (
        send_id TEXT NOT NULL,
        contact_id TEXT NOT NULL,
        address TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued', 'sending', 'sent', 'skipped', 'failed', 'unknown', 'cancelled')),
        reason TEXT,
        lease TEXT,
        provider_ref TEXT,
        at TEXT,
        PRIMARY KEY (send_id, contact_id)
      )`,
      `CREATE INDEX IF NOT EXISTS send_recipients_status ON send_recipients (send_id, status, contact_id)`,
      `CREATE INDEX IF NOT EXISTS send_recipients_contact ON send_recipients (contact_id)`,
      `CREATE TABLE IF NOT EXISTS send_rules (
        id TEXT PRIMARY KEY,
        plugin TEXT NOT NULL,
        on_event TEXT NOT NULL,
        purpose TEXT NOT NULL,
        subject TEXT NOT NULL,
        html TEXT NOT NULL,
        text TEXT NOT NULL,
        business TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'active', 'replaced', 'rejected', 'expired', 'withdrawn', 'stopped')),
        created_at TEXT NOT NULL,
        approved_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS send_rules_on ON send_rules (plugin, on_event, state)`,
      `CREATE TABLE IF NOT EXISTS published_pages (
        path TEXT PRIMARY KEY,
        plugin TEXT NOT NULL,
        title TEXT NOT NULL,
        document TEXT NOT NULL,
        form TEXT NOT NULL,
        approval_id TEXT NOT NULL,
        published_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS published_pages_plugin ON published_pages (plugin)`,
      `CREATE TABLE IF NOT EXISTS public_assets (
        asset_id TEXT PRIMARY KEY,
        published_at TEXT NOT NULL
      )`,
      // An Owner's switch per MCP token: whether the approve tool may decide
      // through it (mcp-approve.ts). Off unless an Owner turns it on.
      `ALTER TABLE mcp_tokens ADD COLUMN may_approve INTEGER NOT NULL DEFAULT 0`,
    ],
  },
  {
    // Issue #242 (docs/store.md section 8): what a person is typing in an
    // html field before they save it, for the preview beside the editor.
    // One row per person, kind and field; kept a day.
    name: "0034_thing_drafts",
    statements: [
      `CREATE TABLE IF NOT EXISTS thing_drafts (
        user_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        field TEXT NOT NULL,
        html TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, kind, field)
      )`,
    ],
  },
  {
    // Issue #248 (docs/store.md section 8): a preview is the plugin's own
    // View of the thing as saved; the core keeps no drafts.
    name: "0035_drop_thing_drafts",
    statements: [`DROP TABLE IF EXISTS thing_drafts`],
  },
  {
    // Issue #244 (docs/store.md section 9): a plugin's kind declares that its
    // items need approval, and one approval of an item is enough for every
    // email the plugin sends under it. Standing rules and the frozen
    // one-message sends go; no data is kept.
    // - item_approvals: one row per ask, keyed by its ticket id: the item's
    //   digest, purpose and event (an automation), and its state.
    // - item_audience: the contacts (and addresses) an approval covers.
    // - sends: one row per email, to one contact. once_key (item and contact,
    //   or item and form post) sends an item at most once to each.
    name: "0036_approved_items",
    statements: [
      `DROP TABLE IF EXISTS send_rules`,
      `DROP TABLE IF EXISTS send_recipients`,
      `DROP TABLE IF EXISTS sends`,
      `CREATE TABLE item_approvals (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        plugin TEXT NOT NULL,
        digest TEXT NOT NULL,
        purpose TEXT NOT NULL CHECK (purpose IN ('marketing', 'transactional')),
        on_event TEXT,
        business TEXT NOT NULL,
        recipients INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'active', 'rejected', 'expired', 'withdrawn', 'changed', 'replaced')),
        reason TEXT,
        created_at TEXT NOT NULL,
        approved_at TEXT,
        ended_at TEXT,
        ended_by TEXT
      )`,
      `CREATE INDEX item_approvals_item ON item_approvals (item_id, state)`,
      `CREATE INDEX item_approvals_plugin ON item_approvals (plugin, state)`,
      `CREATE TABLE item_audience (
        approval_id TEXT NOT NULL,
        contact_id TEXT NOT NULL,
        address TEXT NOT NULL,
        PRIMARY KEY (approval_id, contact_id)
      )`,
      `CREATE INDEX item_audience_contact ON item_audience (contact_id)`,
      `CREATE TABLE sends (
        id TEXT PRIMARY KEY,
        approval_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        plugin TEXT NOT NULL,
        contact_id TEXT NOT NULL,
        address TEXT NOT NULL,
        event_id TEXT,
        once_key TEXT NOT NULL,
        purpose TEXT NOT NULL CHECK (purpose IN ('marketing', 'transactional')),
        subject TEXT NOT NULL,
        html TEXT NOT NULL,
        text TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued', 'sending', 'sent', 'skipped', 'failed', 'unknown', 'cancelled')),
        reason TEXT,
        lease TEXT,
        provider_ref TEXT,
        waiting_until TEXT,
        created_at TEXT NOT NULL,
        at TEXT
      )`,
      // Once per contact (or per form post) counts only an email that went or
      // may have gone, or is waiting to: a cancelled, skipped or failed one
      // frees the key, so the plugin can send it again later.
      `CREATE UNIQUE INDEX sends_once ON sends (once_key) WHERE status IN ('queued', 'sending', 'sent', 'unknown')`,
      `CREATE INDEX sends_status ON sends (status, created_at)`,
      `CREATE INDEX sends_approval ON sends (approval_id, status)`,
      `CREATE INDEX sends_item ON sends (item_id, status)`,
      `CREATE INDEX sends_contact ON sends (contact_id)`,
    ],
  },
  {
    // Issue #258 (senders.ts, docs/kernel.md section 23): sender identities
    // per channel. The email default stays the Owner's setting
    // (email_sender); this table holds the identities an Owner approved
    // besides it. A row is never edited: a different address, name, reply-to
    // or user list is another identity. `users`: a JSON list of user ids, or
    // null for everyone. `checked`: how the domain was verified ('declared':
    // the Owner declared it, because the channel cannot be asked).
    // item_approvals.sender: the identity an approval froze at ask time.
    name: "0037_sender_identities",
    statements: [
      `CREATE TABLE sender_identities (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL CHECK (channel IN ('email')),
        address TEXT NOT NULL,
        name TEXT,
        reply_to TEXT,
        users TEXT,
        checked TEXT NOT NULL CHECK (checked IN ('declared')),
        created_at TEXT NOT NULL,
        requested_by TEXT,
        approval_id TEXT NOT NULL,
        UNIQUE (channel, address)
      )`,
      `ALTER TABLE item_approvals ADD COLUMN sender TEXT`,
    ],
  },
  {
    // Issue #261 (docs/kernel.md section 24): the work plugins report
    // through ACTIVITY (activity.report). Sends, workflow runs and waiting
    // approvals are read where they live; only plugin reports are kept here.
    name: "0038_activity",
    statements: [
      `CREATE TABLE activity (
        id TEXT PRIMARY KEY,
        plugin TEXT NOT NULL,
        title TEXT NOT NULL,
        item TEXT,
        state TEXT NOT NULL CHECK (state IN ('running', 'done', 'failed')),
        done INTEGER,
        total INTEGER,
        message TEXT,
        started_by TEXT,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      )`,
      `CREATE INDEX activity_state ON activity (state, updated_at)`,
      `CREATE INDEX activity_plugin ON activity (plugin, state)`,
      `CREATE INDEX activity_started ON activity (started_at)`,
    ],
  },
  {
    // Issue #262 (docs/kernel.md section 25): one file store. The bytes move
    // to R2 (the FILES binding, media.ts); D1 keeps what each file is. No
    // data is kept: nothing had shipped.
    // - files: id, a safe file name, the type the kernel found, size, where
    //   it came from (an upload, or an import with the plugin and the URL),
    //   who added it and when.
    // - public_files: files an approved page or email uses, public at
    //   /_os/m/<id>/<name> from then on.
    // - media_settings: one row, the Owner's limits (a file, the workspace).
    name: "0039_media",
    statements: [
      `DROP TABLE IF EXISTS public_assets`,
      `DROP TABLE IF EXISTS assets`,
      `CREATE TABLE files (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('upload', 'import')),
        plugin TEXT,
        source_url TEXT,
        added_by TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX files_created ON files (created_at, id)`,
      `CREATE TABLE public_files (
        file_id TEXT PRIMARY KEY,
        published_at TEXT NOT NULL
      )`,
      `CREATE TABLE media_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        max_file_bytes INTEGER NOT NULL,
        quota_bytes INTEGER NOT NULL,
        updated_by TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
    ],
  },
  {
    // Issue #259 (docs/kernel.md section 26): which installed plugin gives
    // the app its theme and which its layout. The values stay in the
    // plugin's manifest.
    name: "0040_appearance",
    statements: [
      `CREATE TABLE appearance (
        slot TEXT PRIMARY KEY CHECK (slot IN ('theme', 'layout')),
        plugin TEXT NOT NULL,
        set_by TEXT NOT NULL,
        set_at TEXT NOT NULL
      )`,
    ],
  },
  {
    // Issue #270: the content type of the installed bundle's icon, or NULL
    // when it has none. The icon itself stays in the supervisor's bundle.
    name: "0041_plugin_icons",
    statements: [`ALTER TABLE plugins ADD COLUMN icon TEXT`],
  },
  {
    // Issue #276 (docs/store.md section 9): an automation names its trigger,
    // frozen at the ask as JSON ({ event, filter }) in item_approvals.on_trigger
    // in place of the bare event name. Nothing had shipped: automation
    // approvals still open end, and the old column goes.
    name: "0042_automation_triggers",
    statements: [
      `UPDATE item_approvals SET state = 'withdrawn', reason = 'Automations now name their trigger. Ask again.', ended_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE on_event IS NOT NULL AND state IN ('pending', 'active')`,
      `ALTER TABLE item_approvals DROP COLUMN on_event`,
      `ALTER TABLE item_approvals ADD COLUMN on_trigger TEXT`,
    ],
  },
];

// The database holds migrations this kernel does not know.
export class SchemaAheadError extends Error {
  readonly unknown: string[];
  constructor(unknown: string[]) {
    super(`the database has kernel migrations this version does not know (${unknown.join(", ")}); was opensignoff rolled back?`);
    this.name = "SchemaAheadError";
    this.unknown = unknown;
  }
}

// One migration run per database binding per isolate.
const ready = new WeakMap<object, Promise<void>>();

// Exported, with the list as a parameter, for the upgrade tests in
// scripts/identity.unit.test.ts.
export async function migrate(db: D1Database, migrations = KERNEL_MIGRATIONS): Promise<void> {
  await db.prepare("CREATE TABLE IF NOT EXISTS _kernel_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)").run();
  const applied = async () => new Set((await db.prepare("SELECT name FROM _kernel_migrations").all<{ name: string }>()).results.map((r) => r.name));
  const done = await applied();
  // Issue #131 (docs/embed.md section 8): a recorded migration this code does
  // not know means the database belongs to a newer kernel (the Worker was
  // rolled back; D1 was not). Stop before writing anything.
  const known = new Set(migrations.map((m) => m.name));
  const unknown = [...done].filter((n) => !known.has(n)).sort();
  if (unknown.length > 0) throw new SchemaAheadError(unknown);
  for (const m of migrations) {
    if (done.has(m.name)) continue;
    // A D1 batch runs as one transaction.
    try {
      await db.batch([
        ...m.statements.map((s) => db.prepare(s)),
        db.prepare("INSERT OR IGNORE INTO _kernel_migrations (name, applied_at) VALUES (?, ?)").bind(m.name, new Date().toISOString()),
      ]);
    } catch (err) {
      // A statement without IF NOT EXISTS (ALTER TABLE ADD COLUMN) fails if
      // another isolate applied the same migration since `done` was read.
      // The batch rolled back; if the migration is now recorded, carry on.
      if (!(await applied()).has(m.name)) throw err;
    }
  }
}

// The database, with the schema applied. Every kernel module goes through
// this. A failed attempt is not cached, so the next call tries again.
export async function database(env: Pick<KernelEnv, "DB">): Promise<D1Database> {
  let p = ready.get(env.DB);
  if (!p) {
    p = migrate(env.DB).catch((err) => {
      ready.delete(env.DB);
      throw err;
    });
    ready.set(env.DB, p);
  }
  await p;
  return env.DB;
}

export const SCHEMA_AHEAD_TEXT = "opensignoff is unavailable: its database is newer than this version. Please try again later.\n";

// The schema guard at the kernel's three doors: the kernel API, /mcp and the
// public router (api.ts, mcp.ts, public-site.ts), in both modes. When the
// database is ahead of this code it answers a plain 503 and logs why, before
// any handler runs, so nothing is written; null otherwise. Other database
// errors are not answered here: the handler meets them as before.
export async function schemaRefusal(env: Pick<KernelEnv, "DB">): Promise<Response | null> {
  try {
    await database(env);
    return null;
  } catch (err) {
    if (!(err instanceof SchemaAheadError)) return null;
    console.error(`opensignoff: refusing /api, /mcp and the public routes: ${err.message}`);
    return new Response(SCHEMA_AHEAD_TEXT, {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" },
    });
  }
}
