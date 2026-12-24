// The kernel's D1 schema: identity, vault, contacts and their timeline, the
// plugin registry, the store, approvals and sending. One source for tests and
// production: the kernel applies these migrations itself, in order, the first
// time an isolate touches the database. Each migration is one transaction and
// the record in _kernel_migrations is written with INSERT OR IGNORE. Two
// isolates starting at once cannot apply a migration twice: the loser's
// transaction fails on a table or column that is already there, rolls back,
// and migrate() finds the migration recorded.
//
// Append only: never edit a migration that has shipped, add a new one.
// The earlier steps were folded into 0043_schema (issue #294), before any
// release counted on them; migrate() below says how a database that has them starts.
// scripts/fixtures/kernel-schema.json is the schema a new database ends with
// (scripts/kernel-schema.ts).
import type { KernelEnv } from "./env.ts";

export const KERNEL_MIGRATIONS: { name: string; statements: string[] }[] = [
  {
    name: "0043_schema",
    statements: [
      // Identity. pw_algorithm names the password hash; a disabled user keeps
      // their row (disabled_at, disabled_by).
      `CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('owner', 'marketer', 'staff')),
        pw_hash TEXT,
        pw_salt TEXT,
        pw_iterations INTEGER,
        invite_hash TEXT UNIQUE,
        invite_expires_at TEXT,
        created_at TEXT NOT NULL,
        pw_algorithm TEXT,
        disabled_at TEXT,
        disabled_by TEXT
      )`,
      `CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users (id),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`,
      `CREATE INDEX sessions_user ON sessions (user_id)`,
      `CREATE INDEX sessions_expires ON sessions (expires_at)`,
      // The login rate limit (identity.ts).
      `CREATE TABLE login_attempts (
        id INTEGER PRIMARY KEY,
        key TEXT NOT NULL,
        at TEXT NOT NULL
      )`,
      `CREATE INDEX login_attempts_key ON login_attempts (key, at)`,
      `CREATE INDEX login_attempts_at ON login_attempts (at)`,
      // Tokens for the MCP endpoint (/mcp). An Owner creates one for a
      // workspace user; the token is shown once and only its SHA-256 is
      // stored. Revoking keeps the row (revoked_at) so the list shows it.
      // may_approve: an Owner's switch per token, whether the approve tool may
      // decide through it (mcp-approve.ts). Off unless an Owner turns it on.
      `CREATE TABLE mcp_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users (id),
        token_hash TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT,
        may_approve INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE INDEX mcp_tokens_user ON mcp_tokens (user_id)`,
      // The vault: third-party secrets per plugin, encrypted.
      `CREATE TABLE vault (
        plugin TEXT NOT NULL,
        name TEXT NOT NULL,
        iv TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        key_version INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        PRIMARY KEY (plugin, name)
      )`,

      // Contacts and the one chronological activity timeline. The timeline is
      // append only: the kernel has no code that updates or deletes a row,
      // except the deletion of a contact on an Owner's request (deletion.ts).
      // timeline.origin is "form" for entries the kernel wrote from a public
      // form, so they come back as untrusted text with source "form".
      `CREATE TABLE contacts (
        id TEXT PRIMARY KEY,
        name TEXT,
        email TEXT UNIQUE,
        phone TEXT UNIQUE,
        notes TEXT,
        tags TEXT NOT NULL DEFAULT '[]',
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE timeline (
        id TEXT PRIMARY KEY,
        contact_id TEXT NOT NULL REFERENCES contacts (id),
        source TEXT NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        data TEXT,
        at TEXT NOT NULL,
        seq INTEGER NOT NULL,
        origin TEXT
      )`,
      `CREATE INDEX timeline_contact ON timeline (contact_id, at, seq)`,
      // A contact search's event clause looks for one kind of entry from one
      // source on each contact.
      `CREATE INDEX timeline_contact_kind ON timeline (contact_id, source, kind, at)`,
      // The values of the contact fields plugins declare (manifest
      // contactFields), one row per contact, plugin and field (docs/kernel.md
      // section 22). text, choice and date (YYYY-MM-DD) values are in
      // text_value; number and boolean (0 or 1) in num_value. `type` is the
      // declared type when the value was written: a value whose type no longer
      // matches the installed declaration is never read; it is kept (a
      // rollback may bring it back) and deleted only with the plugin's data or
      // the contact.
      `CREATE TABLE contact_field_values (
        contact_id TEXT NOT NULL REFERENCES contacts (id),
        plugin TEXT NOT NULL,
        field TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('text', 'number', 'boolean', 'date', 'choice')),
        text_value TEXT,
        num_value REAL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (contact_id, plugin, field)
      )`,
      `CREATE INDEX contact_field_values_text ON contact_field_values (plugin, field, text_value)`,
      `CREATE INDEX contact_field_values_num ON contact_field_values (plugin, field, num_value)`,
      // One row per contact and tag, a copy of contacts.tags kept in step by
      // crm.ts, so a contact search finds contacts by tag through an index.
      `CREATE TABLE contact_tags (
        contact_id TEXT NOT NULL REFERENCES contacts (id),
        tag TEXT NOT NULL,
        PRIMARY KEY (contact_id, tag)
      )`,
      `CREATE INDEX contact_tags_tag ON contact_tags (tag, contact_id)`,

      // Consent. `consents` keeps what a visitor agreed to on a public form,
      // with the exact text shown. `contact_consents` (consent.ts) holds one
      // row per consent given or withdrawn, per purpose; email is the only
      // channel.
      `CREATE TABLE consents (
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
      `CREATE INDEX consents_contact ON consents (contact_id, given_at)`,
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
      // The suppression list (suppression.ts). One row per channel, address
      // and reason. `fingerprint` is an HMAC of the normalized address under a
      // key derived from VAULT_KEY, and every lookup goes by it; `address` is
      // the normalized address itself, shown to the Owner, and may be cleared
      // (a contact deletion) without losing the entry. A removal by the Owner
      // is recorded, not deleted; a new event for the same address and reason
      // puts it back.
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
      // Contact deletion on request (deletion.ts, docs/kernel.md section 20).
      // - contact_deletions: one row per deletion, with no personal detail:
      //   who deleted, when, the event that told the plugins, and counts.
      // - contact_deletion_plugins: per deletion, each plugin that could hold
      //   the contact's data and whether it confirmed (handled the
      //   crm.contact.deleted event without an error).
      // - do_not_contact: a keyed one-way fingerprint (HMAC-SHA-256 under a
      //   key derived from VAULT_KEY) of each deleted address. A contact
      //   holding a listed address gets no marketing message, whatever consent
      //   a later import or form records. Never the address itself.
      // - do_not_contact_removals: an Owner's removal of an address from that
      //   list (do-not-contact.ts): who, when and the fingerprint.
      `CREATE TABLE contact_deletions (
        id TEXT PRIMARY KEY,
        deleted_by TEXT NOT NULL,
        deleted_at TEXT NOT NULL,
        event_id TEXT,
        counts TEXT NOT NULL
      )`,
      `CREATE INDEX contact_deletions_at ON contact_deletions (deleted_at)`,
      `CREATE TABLE contact_deletion_plugins (
        deletion_id TEXT NOT NULL REFERENCES contact_deletions (id),
        plugin TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('waiting', 'confirmed', 'failed', 'not_subscribed', 'kept_data')),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (deletion_id, plugin)
      )`,
      `CREATE TABLE do_not_contact (
        fingerprint TEXT PRIMARY KEY,
        channel TEXT NOT NULL CHECK (channel = 'email'),
        added_at TEXT NOT NULL
      )`,
      `CREATE TABLE do_not_contact_removals (
        id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        channel TEXT NOT NULL CHECK (channel = 'email'),
        listed_at TEXT NOT NULL,
        removed_by TEXT NOT NULL,
        removed_at TEXT NOT NULL
      )`,
      `CREATE INDEX do_not_contact_removals_at ON do_not_contact_removals (removed_at)`,

      // Plugins. `plugins` is a read copy of what each PluginSupervisor holds,
      // so the kernel can list installed plugins (shell, event fan-out, cron);
      // the supervisor Durable Object stays the source of truth. `icon` is the
      // content type of the bundle's icon, or NULL when it has none.
      `CREATE TABLE plugins (
        name TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        version TEXT NOT NULL,
        manifest TEXT NOT NULL,
        installed_at TEXT NOT NULL,
        icon TEXT
      )`,
      // Uninstalled plugins whose database is kept, a read copy of each
      // supervisor's own record, for the shell's Plugins screen.
      `CREATE TABLE kept_plugin_data (
        name TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        version TEXT NOT NULL,
        uninstalled_at TEXT NOT NULL,
        delete_after TEXT NOT NULL,
        uninstalled_by TEXT NOT NULL
      )`,
      // A plain-English log per plugin of what the kernel did about it
      // (CLAUDE.md risk 1), read by kind and pruned by age.
      `CREATE TABLE plugin_log (
        id TEXT PRIMARY KEY,
        plugin TEXT NOT NULL,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        message TEXT NOT NULL,
        data TEXT
      )`,
      `CREATE INDEX plugin_log_plugin ON plugin_log (plugin, at)`,
      `CREATE INDEX plugin_log_kind ON plugin_log (plugin, kind, at)`,
      `CREATE INDEX plugin_log_at ON plugin_log (at)`,
      // Live plugin previews per user, and every preview code load in the
      // last hour, for the caps in preview-cap.ts.
      `CREATE TABLE previews (
        id TEXT PRIMARY KEY,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`,
      `CREATE INDEX previews_user ON previews (created_by, expires_at)`,
      `CREATE TABLE preview_loads (
        id TEXT PRIMARY KEY,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX preview_loads_user ON preview_loads (created_by, created_at)`,
      // Which installed plugin gives the app its theme and which its layout
      // (docs/kernel.md section 26). The values stay in the plugin's manifest.
      `CREATE TABLE appearance (
        slot TEXT PRIMARY KEY CHECK (slot IN ('theme', 'layout')),
        plugin TEXT NOT NULL,
        set_by TEXT NOT NULL,
        set_at TEXT NOT NULL
      )`,

      // Events, workflows and notifications. Every event emitted by a plugin
      // or the core, with its causation: `root_id` is the first event of the
      // chain, `depth` the number of handler hops before it, `chain` the
      // plugins whose handlers are on the path, `caused_by` the plugin whose
      // call produced it (for rate limits), `status` "delivering" or "cut"
      // (not delivered, see events.ts).
      `CREATE TABLE events (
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
      `CREATE INDEX events_caused_by ON events (caused_by, occurred_at)`,
      // Plugin workflow runs. `phase` is the kernel's own record of where the
      // run is parked, because the local runtime reports "running" for a
      // parked instance (docs/spike.md, issue #10).
      `CREATE TABLE workflow_runs (
        instance_id TEXT PRIMARY KEY,
        plugin TEXT NOT NULL,
        workflow TEXT NOT NULL,
        phase TEXT NOT NULL,
        outcome TEXT,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX workflow_runs_plugin ON workflow_runs (plugin, started_at)`,
      // In-app notifications to workspace users (core.notify team).
      `CREATE TABLE notifications (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users (id),
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        link TEXT,
        created_at TEXT NOT NULL,
        read_at TEXT
      )`,
      `CREATE INDEX notifications_user ON notifications (user_id, created_at)`,
      // The work plugins report through ACTIVITY (activity.report,
      // docs/kernel.md section 24). Sends, workflow runs and waiting approvals
      // are read where they live; only plugin reports are kept here.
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

      // The store (store.ts, docs/store.md): every item of every kind a plugin
      // declares in one table, the ids its link fields hold in another.
      `CREATE TABLE things (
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
      `CREATE INDEX things_kind_name ON things (kind, name)`,
      `CREATE INDEX things_kind_owner ON things (kind, owner)`,
      `CREATE INDEX things_kind_updated ON things (kind, updated_at)`,
      `CREATE TABLE thing_links (
        from_id TEXT NOT NULL,
        field TEXT NOT NULL,
        to_id TEXT NOT NULL,
        PRIMARY KEY (from_id, field, to_id)
      )`,
      `CREATE INDEX thing_links_to ON thing_links (to_id)`,

      // Sending (sends.ts, docs/store.md section 9). A plugin's kind declares
      // that its items need approval, and one approval of an item is enough
      // for every email the plugin sends under it.
      // - item_approvals: one row per ask, keyed by its ticket id: the item's
      //   digest, purpose and state; `sender` is the identity the ask froze;
      //   `on_trigger` the trigger the ask froze as JSON ({ event, filter })
      //   for an item that sends each time its trigger fires, else NULL.
      // - item_audience: the contacts (and addresses) an approval covers.
      // - sends: one row per email, to one contact. once_key (item and
      //   contact, or item and form post) sends an item at most once to each.
      `CREATE TABLE item_approvals (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        plugin TEXT NOT NULL,
        digest TEXT NOT NULL,
        purpose TEXT NOT NULL CHECK (purpose IN ('marketing', 'transactional')),
        business TEXT NOT NULL,
        recipients INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'active', 'rejected', 'expired', 'withdrawn', 'changed', 'replaced')),
        reason TEXT,
        created_at TEXT NOT NULL,
        approved_at TEXT,
        ended_at TEXT,
        ended_by TEXT,
        sender TEXT,
        on_trigger TEXT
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
      // The sender of every email the kernel sends through Cloudflare Email
      // Service, an Owner setting (email-channel.ts). One row; no row means no
      // from address, and every email is refused until there is.
      `CREATE TABLE email_sender (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        from_address TEXT NOT NULL,
        from_name TEXT,
        reply_to TEXT,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL
      )`,
      // Sender identities an Owner approved besides that default (senders.ts,
      // docs/kernel.md section 23). A row is never edited: a different
      // address, name, reply-to or user list is another identity. `users`: a
      // JSON list of user ids, or null for everyone. `checked`: how the domain
      // was verified ('declared': the Owner declared it, because the channel
      // cannot be asked).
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
      // The Owner's sending limits (send-limits.ts; defaults there when there
      // is no row), every change to them, so raising a limit is always on
      // record, and the per-UTC-day counters of messages sent, with the
      // once-a-day notice markers.
      `CREATE TABLE sending_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        send_recipients INTEGER NOT NULL,
        daily_messages INTEGER NOT NULL,
        pending_per_plugin INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL
      )`,
      `CREATE TABLE sending_limit_changes (
        id TEXT PRIMARY KEY,
        at TEXT NOT NULL,
        by TEXT NOT NULL,
        setting TEXT NOT NULL,
        from_value INTEGER NOT NULL,
        to_value INTEGER NOT NULL
      )`,
      `CREATE INDEX sending_limit_changes_at ON sending_limit_changes (at)`,
      `CREATE TABLE send_counters (
        key TEXT NOT NULL,
        day INTEGER NOT NULL,
        n INTEGER NOT NULL,
        PRIMARY KEY (key, day)
      )`,

      // The public site. The business identity shown on pages and in emails
      // (one row). published_pages: the live page at each path (gate.publish),
      // the document exactly as approved. form_counters: the public form
      // endpoint's fixed-window counters, one row per key and window, with
      // that key's limit; `ends_at` (ms) lets the cron delete ended windows.
      // Client keys hold a SHA-256 of the client IP, never the IP.
      `CREATE TABLE business_identity (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        name TEXT NOT NULL,
        address TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL
      )`,
      `CREATE TABLE published_pages (
        path TEXT PRIMARY KEY,
        plugin TEXT NOT NULL,
        title TEXT NOT NULL,
        document TEXT NOT NULL,
        form TEXT NOT NULL,
        approval_id TEXT NOT NULL,
        published_at TEXT NOT NULL
      )`,
      `CREATE INDEX published_pages_plugin ON published_pages (plugin)`,
      `CREATE TABLE form_counters (
        key TEXT NOT NULL,
        window_start INTEGER NOT NULL,
        lim INTEGER NOT NULL,
        n INTEGER NOT NULL,
        ends_at INTEGER NOT NULL,
        PRIMARY KEY (key, window_start)
      )`,
      `CREATE INDEX form_counters_ends ON form_counters (ends_at)`,
      // One file store (media.ts, docs/kernel.md section 25): the bytes in R2
      // (the FILES binding), what each file is here.
      // - files: id, a safe file name, the type the kernel found, size, where
      //   it came from (an upload, or an import with the plugin and the URL),
      //   who added it and when.
      // - public_files: files an approved page or email uses, public from
      //   then on (per version since 0045_file_versions).
      // - media_settings: one row, the Owner's limits (a file, the workspace).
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
    // Issue #295 (file-fields.ts, docs/kernel.md section 27): details plugins
    // keep on files, one row per file, plugin and field; a tags field also
    // has one row per tag in file_field_tags, for Media's filter. Both go
    // with the file (ON DELETE CASCADE), so a refused delete keeps them.
    name: "0044_file_fields",
    statements: [
      `CREATE TABLE file_field_values (
        file_id TEXT NOT NULL REFERENCES files (id) ON DELETE CASCADE,
        plugin TEXT NOT NULL,
        field TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('text', 'longtext', 'number', 'boolean', 'date', 'choice', 'tags')),
        text_value TEXT,
        num_value REAL,
        updated_by TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (file_id, plugin, field)
      )`,
      `CREATE TABLE file_field_tags (
        file_id TEXT NOT NULL REFERENCES files (id) ON DELETE CASCADE,
        plugin TEXT NOT NULL,
        field TEXT NOT NULL,
        tag TEXT NOT NULL,
        PRIMARY KEY (file_id, plugin, field, tag)
      )`,
      `CREATE INDEX file_field_tags_tag ON file_field_tags (plugin, field, tag, file_id)`,
      // How many files and contacts hold each tag, kept by triggers on every
      // insert and delete (a file's or a contact's cascade too), so the
      // filters read the top 50 from an index instead of counting every tag
      // row on each load.
      `CREATE TABLE file_tag_counts (
        plugin TEXT NOT NULL,
        field TEXT NOT NULL,
        tag TEXT NOT NULL,
        n INTEGER NOT NULL,
        PRIMARY KEY (plugin, field, tag)
      )`,
      `CREATE INDEX file_tag_counts_top ON file_tag_counts (plugin, field, n DESC, tag)`,
      `CREATE TRIGGER file_field_tags_count_in AFTER INSERT ON file_field_tags BEGIN
        INSERT INTO file_tag_counts (plugin, field, tag, n) VALUES (NEW.plugin, NEW.field, NEW.tag, 1)
          ON CONFLICT (plugin, field, tag) DO UPDATE SET n = n + 1;
      END`,
      `CREATE TRIGGER file_field_tags_count_out AFTER DELETE ON file_field_tags BEGIN
        UPDATE file_tag_counts SET n = n - 1 WHERE plugin = OLD.plugin AND field = OLD.field AND tag = OLD.tag;
        DELETE FROM file_tag_counts WHERE plugin = OLD.plugin AND field = OLD.field AND tag = OLD.tag AND n <= 0;
      END`,
      `CREATE TABLE contact_tag_counts (tag TEXT PRIMARY KEY, n INTEGER NOT NULL)`,
      `CREATE INDEX contact_tag_counts_top ON contact_tag_counts (n DESC, tag)`,
      `INSERT INTO contact_tag_counts (tag, n) SELECT tag, COUNT(*) FROM contact_tags GROUP BY tag`,
      `CREATE TRIGGER contact_tags_count_in AFTER INSERT ON contact_tags BEGIN
        INSERT INTO contact_tag_counts (tag, n) VALUES (NEW.tag, 1) ON CONFLICT (tag) DO UPDATE SET n = n + 1;
      END`,
      `CREATE TRIGGER contact_tags_count_out AFTER DELETE ON contact_tags BEGIN
        UPDATE contact_tag_counts SET n = n - 1 WHERE tag = OLD.tag;
        DELETE FROM contact_tag_counts WHERE tag = OLD.tag AND n <= 0;
      END`,
    ],
  },
  {
    // Issue #297 (media.ts, media-use.ts, docs/kernel.md section 25): a file
    // id is a stable name with versions. files.version is the current one;
    // file_versions holds each version's own name, type, size and R2 key
    // (the first keeps the file's own key, files/<id>). public_files marks a
    // version public, so a new version of a public file stays private until
    // a sign-off. approval_files pins the version an item's send approval
    // was asked with, so the delete guard of an old version reads D1 only.
    name: "0045_file_versions",
    statements: [
      `ALTER TABLE files ADD COLUMN version INTEGER NOT NULL DEFAULT 1`,
      `CREATE TABLE file_versions (
        file_id TEXT NOT NULL REFERENCES files (id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        name TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        object_key TEXT NOT NULL,
        plugin TEXT,
        added_by TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (file_id, version)
      )`,
      `INSERT INTO file_versions (file_id, version, name, content_type, size, object_key, plugin, added_by, created_at)
        SELECT id, 1, name, content_type, size, 'files/' || id, plugin, added_by, created_at FROM files`,
      `ALTER TABLE public_files RENAME TO public_files_0044`,
      `CREATE TABLE public_files (
        file_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        published_at TEXT NOT NULL,
        PRIMARY KEY (file_id, version)
      )`,
      `INSERT INTO public_files (file_id, version, published_at) SELECT file_id, 1, published_at FROM public_files_0044`,
      `DROP TABLE public_files_0044`,
      `CREATE TABLE approval_files (
        approval_id TEXT NOT NULL,
        file_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        PRIMARY KEY (approval_id, file_id)
      )`,
      `CREATE INDEX approval_files_version ON approval_files (file_id, version)`,
    ],
  },
  {
    // Issue #307 (flows.ts, contact-events.ts, docs/kernel.md section 30):
    // - contact_events: what happened to a contact, one row per thing, read
    //   by a flow's conditions and exits ("event E happened for this person
    //   since step S"). Any part of the kernel that records an event about
    //   a contact writes here (recordContactEvent).
    // - flow_runs: one row per person a flow runs for, unique on the item,
    //   the triggering event and the contact, so a second delivery of the
    //   same event starts no second run; and at most one running per item
    //   and person.
    // - item_approvals.flow: the flow the ask froze, as JSON; NULL for an
    //   item without one.
    // - sends.step: the flow step an email was sent at, with its pass
    //   ("again#2"); NULL outside a flow.
    name: "0046_flows",
    statements: [
      `CREATE TABLE contact_events (
        id TEXT PRIMARY KEY,
        contact_id TEXT NOT NULL,
        type TEXT NOT NULL,
        item_id TEXT,
        step TEXT,
        event_id TEXT,
        at TEXT NOT NULL
      )`,
      `CREATE INDEX contact_events_contact ON contact_events (contact_id, type, at)`,
      `CREATE TABLE flow_runs (
        id TEXT PRIMARY KEY,
        approval_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        plugin TEXT NOT NULL,
        contact_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('running', 'waiting', 'done', 'exited')),
        step TEXT,
        reason TEXT,
        sent INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (item_id, event_id, contact_id)
      )`,
      // One running run per item and person: a person already in a flow is
      // not started in it again until that run ends, so the card's "at most
      // N emails per person" holds while they are in it.
      `CREATE UNIQUE INDEX flow_runs_one ON flow_runs (item_id, contact_id) WHERE state IN ('running', 'waiting')`,
      `CREATE INDEX flow_runs_contact ON flow_runs (contact_id)`,
      `CREATE INDEX flow_runs_approval ON flow_runs (approval_id, state)`,
      `ALTER TABLE item_approvals ADD COLUMN flow TEXT`,
      `ALTER TABLE sends ADD COLUMN step TEXT`,
    ],
  },
  {
    // Issue #309: email engagement (engagement.ts). The Owner's "track link
    // clicks" setting (on unless turned off), and whether an item's approval
    // was asked with it on (the card says so; delivery tracks only then).
    // send_links keeps each tracked link of a sent email, so a click
    // redirects only to the link that was sent (sends.html is cleared once
    // an email is settled); send_engagement keeps the provider-reported
    // delivery, each kind of bounce and open of a send, once each, and the
    // claim of its first click (one timeline entry). A provider event names
    // its message by the provider's id, sends.provider_ref, and matches only
    // a send whose sends.provider is that provider.
    name: "0047_email_engagement",
    statements: [
      `ALTER TABLE sending_settings ADD COLUMN track_clicks INTEGER NOT NULL DEFAULT 1`,
      `ALTER TABLE item_approvals ADD COLUMN track_clicks INTEGER NOT NULL DEFAULT 0`,
      `CREATE TABLE send_links (
        send_id TEXT NOT NULL,
        idx INTEGER NOT NULL,
        url TEXT NOT NULL,
        created_at TEXT NOT NULL,
        clicks INTEGER NOT NULL DEFAULT 0,
        first_clicked_at TEXT,
        last_clicked_at TEXT,
        PRIMARY KEY (send_id, idx)
      )`,
      `CREATE INDEX send_links_created ON send_links (created_at)`,
      `CREATE TABLE send_engagement (
        send_id TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('delivered', 'bounced_soft', 'bounced_hard', 'opened', 'clicked')),
        at TEXT NOT NULL,
        PRIMARY KEY (send_id, type)
      )`,
      `ALTER TABLE sends ADD COLUMN provider TEXT`,
      `CREATE INDEX sends_provider_ref ON sends (provider, provider_ref) WHERE provider_ref IS NOT NULL`,
    ],
  },
  {
    // Issue #323: consent stays with the address. contact_consents.address is
    // the contact's email address the record was made for: express consent
    // counts only while the contact still has that address (consent.ts
    // decide), so a changed address starts as "not yet agreed". A withdrawal
    // keeps the address too, for the record; it counts for the contact
    // whatever its address.
    name: "0048_consent_address",
    statements: [`ALTER TABLE contact_consents ADD COLUMN address TEXT`],
  },
  {
    // Issue #322: cycle detection (events.ts, "Lineage"). `lineage` is the
    // list of "<item>|<contact>" pairs already on an event's cause chain: the
    // flow runs and sends that led to it. An event, a run and a send each
    // keep theirs, so a run or send of the same item to the same person is
    // refused further down the chain. per_person_daily is the Owner's
    // ceiling on emails to one person in 24 hours (0: off; 20 by default).
    // sends_event finds a handler's own sends for the events it raises.
    // Numbered after 0048_consent_address (issue #323).
    name: "0049_cause_lineage",
    statements: [
      `ALTER TABLE events ADD COLUMN lineage TEXT NOT NULL DEFAULT '[]'`,
      `ALTER TABLE sends ADD COLUMN lineage TEXT NOT NULL DEFAULT '[]'`,
      `ALTER TABLE flow_runs ADD COLUMN lineage TEXT NOT NULL DEFAULT '[]'`,
      `ALTER TABLE sending_settings ADD COLUMN per_person_daily INTEGER NOT NULL DEFAULT 20`,
      `CREATE INDEX sends_contact_at ON sends (contact_id, at) WHERE status IN ('sending', 'sent', 'unknown')`,
      `CREATE INDEX sends_event ON sends (event_id, plugin) WHERE event_id IS NOT NULL`,
    ],
  },
  {
    // Issue #335: the Owner's "track opens" setting (on unless turned off),
    // and whether an item's approval was asked with it on (the card says
    // so; delivery adds the open image only then). An open from the image
    // is kept in send_engagement as 'opened', like a provider's, so a send
    // is reported opened once whichever comes first.
    name: "0050_open_tracking",
    statements: [
      `ALTER TABLE sending_settings ADD COLUMN track_opens INTEGER NOT NULL DEFAULT 1`,
      `ALTER TABLE item_approvals ADD COLUMN track_opens INTEGER NOT NULL DEFAULT 0`,
    ],
  },
  {
    // Issue #336: the Owner's "track clicks and opens on transactional
    // email" setting, off unless turned on. Whether an item was asked with
    // it on is kept in its ticket (and in item_approvals.track_clicks and
    // track_opens, as for marketing email).
    name: "0051_track_transactional",
    statements: [`ALTER TABLE sending_settings ADD COLUMN track_transactional INTEGER NOT NULL DEFAULT 0`],
  },
  {
    // Issue #342: consent a plugin records (CRM.recordConsent,
    // withdrawConsent). `label` is the plugin's short name for where it came
    // from (such as the hook's name), shown with the plugin's name; the
    // kernel's own `reason` says it came through a plugin. The exact text the
    // person agreed to is in `consents`, under the same id, as for a form.
    name: "0052_consent_label",
    statements: [`ALTER TABLE contact_consents ADD COLUMN label TEXT`],
  },
  {
    // Issue #341: calls from outside to a plugin's inbound action
    // (inbound.ts). inbound_keys: the keys an Owner created per plugin, the
    // secret itself in the vault (owner _kernel, name inbound:<plugin>:<id>);
    // a revoked key's row and secret are deleted. inbound_public: calls
    // without a key, on or off, and the origins allowed. inbound_answers:
    // the answer to a key call with an Idempotency-Key, kept 24 hours
    // ('running' while the action runs, so a repeat cannot run it twice).
    // The limits count in form_counters, under keys starting with "h".
    name: "0053_inbound",
    statements: [
      `CREATE TABLE inbound_keys (id TEXT PRIMARY KEY, plugin TEXT NOT NULL, label TEXT NOT NULL, created_at TEXT NOT NULL, created_by TEXT NOT NULL, last_used_at TEXT)`,
      `CREATE INDEX inbound_keys_plugin ON inbound_keys (plugin)`,
      `CREATE TABLE inbound_public (plugin TEXT PRIMARY KEY, enabled INTEGER NOT NULL, origins TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL)`,
      `CREATE TABLE inbound_answers (plugin TEXT NOT NULL, key_id TEXT NOT NULL, idem_key TEXT NOT NULL, state TEXT NOT NULL, status INTEGER, body TEXT, expires_at INTEGER NOT NULL, PRIMARY KEY (plugin, key_id, idem_key))`,
      `CREATE INDEX inbound_answers_expires ON inbound_answers (expires_at)`,
    ],
  },
  {
    // Issue #343: every catalog bundle the kernel turned into an install or
    // upgrade ticket, by its bundle hash. Only the kernel's catalog path
    // writes it, never a caller's bundle. An installed plugin whose hash is
    // here follows the catalog; one whose earlier version's hash is here is
    // the workspace's own version, based on that catalog version (catalog.ts).
    name: "0054_catalog",
    statements: [
      `CREATE TABLE catalog_bundles (
        name TEXT NOT NULL,
        hash TEXT NOT NULL,
        version TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (name, hash)
      )`,
    ],
  },
  {
    // Issue #350 (share.ts, docs/kernel.md section 33): the files an item of
    // a share kind may hand out links to, each at the version its ask froze
    // (also pinned in approval_files, so the version is kept), with the
    // field that named it and how many links were given out for it. Never
    // public_files: a share file is served only through a signed link.
    name: "0055_share_links",
    statements: [
      `CREATE TABLE approval_shares (
        approval_id TEXT NOT NULL,
        file_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        field TEXT NOT NULL,
        links INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (approval_id, file_id)
      )`,
    ],
  },
  {
    // Issue #351: backups (backups.ts, docs/kernel.md section 34).
    // - backup_settings: one row. The public half of the Owner's backup key
    //   (never a key that decrypts), the schedule in the workspace's time
    //   zone, retention, the last due time a run started for, and the last
    //   self-check.
    // - backup_destination: one row. Where backups go (the R2 binding, or a
    //   plugin with backup.destination), the target and the plugin's hosts as
    //   approved; 'pending' until an Owner signs off the kernel.backup ticket.
    // - backup_runs: one row per backup, dry run or restore, advanced in
    //   steps by the minute cron. `data_key` is the run's data key sealed
    //   under a key derived from VAULT_KEY, only while the run lasts.
    // - backups: every backup that finished, until retention deletes it.
    name: "0056_backups",
    statements: [
      `CREATE TABLE backup_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        public_key TEXT,
        key_created_at TEXT,
        key_created_by TEXT,
        enabled INTEGER NOT NULL DEFAULT 0,
        frequency TEXT NOT NULL DEFAULT 'daily' CHECK (frequency IN ('daily', 'weekly', 'monthly')),
        day INTEGER NOT NULL DEFAULT 0,
        time TEXT NOT NULL DEFAULT '03:00',
        time_zone TEXT NOT NULL DEFAULT 'UTC',
        keep_daily INTEGER NOT NULL DEFAULT 7,
        keep_weekly INTEGER NOT NULL DEFAULT 4,
        keep_monthly INTEGER NOT NULL DEFAULT 12,
        keep_yearly INTEGER NOT NULL DEFAULT 2,
        last_due INTEGER,
        missed_at TEXT,
        selfcheck_at TEXT,
        selfcheck_backup TEXT,
        selfcheck_ok INTEGER,
        selfcheck_message TEXT,
        include_files INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT,
        updated_by TEXT
      )`,
      // A version restored from a backup that did not hold its bytes (files
      // left out, or missing when it was made): when, so it shows as missing.
      `ALTER TABLE file_versions ADD COLUMN missing_since TEXT`,
      `CREATE TABLE backup_destination (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        kind TEXT NOT NULL CHECK (kind IN ('r2', 'plugin')),
        plugin TEXT,
        target TEXT NOT NULL,
        hosts TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'active')),
        approval_id TEXT,
        requested_by TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        approved_at TEXT
      )`,
      `CREATE TABLE backup_runs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('backup', 'dryrun', 'restore')),
        backup_id TEXT NOT NULL,
        trigger TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('running', 'done', 'failed')),
        phase TEXT NOT NULL,
        cursor TEXT NOT NULL,
        tallies TEXT NOT NULL,
        parts TEXT NOT NULL,
        data_key TEXT,
        selfcheck INTEGER NOT NULL DEFAULT 0,
        report TEXT,
        error TEXT,
        started_by TEXT,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT,
        lease_until INTEGER NOT NULL DEFAULT 0,
        lease TEXT,
        cleaned INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE INDEX backup_runs_state ON backup_runs (state, kind)`,
      `CREATE TABLE backups (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        finished_at TEXT NOT NULL,
        trigger TEXT NOT NULL,
        parts INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        destination TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('kept', 'deleted')),
        verified INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT
      )`,
      // The change log of the backup settings: who changed what, and when.
      `CREATE TABLE backup_changes (
        id TEXT PRIMARY KEY,
        at TEXT NOT NULL,
        by TEXT,
        what TEXT NOT NULL
      )`,
      `CREATE INDEX backup_changes_at ON backup_changes (at)`,
    ],
  },
  {
    // Issue #366: the place an Owner asked for, apart from the approved one,
    // so backups keep going to the approved place until the new one is
    // approved (then it replaces backup_destination). One row; its ticket's
    // state (pending, rejected, withdrawn, expired, or approved but failed)
    // is read from the approval queue. A place still waiting in
    // backup_destination moves here.
    name: "0057_backup_next",
    statements: [
      `CREATE TABLE backup_destination_next (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        kind TEXT NOT NULL CHECK (kind IN ('r2', 'plugin')),
        plugin TEXT,
        target TEXT NOT NULL,
        hosts TEXT NOT NULL,
        approval_id TEXT NOT NULL,
        requested_by TEXT NOT NULL,
        requested_at TEXT NOT NULL
      )`,
      `INSERT INTO backup_destination_next (id, kind, plugin, target, hosts, approval_id, requested_by, requested_at)
        SELECT 1, kind, plugin, target, hosts, approval_id, requested_by, requested_at FROM backup_destination WHERE state = 'pending' AND approval_id IS NOT NULL`,
      `DELETE FROM backup_destination WHERE state = 'pending' AND approval_id IS NOT NULL`,
      // The place a run was started for and the place a kept backup is at
      // (JSON: kind, plugin, target, hosts, approvalId), so a run never
      // follows a switch and retention, restore and clean-up reach the
      // backup's own place.
      `ALTER TABLE backup_runs ADD COLUMN place TEXT`,
      `ALTER TABLE backups ADD COLUMN place TEXT`,
    ],
  },
  {
    // Issue #367: internal notifications (internal.ts, docs/kernel.md
    // section 35). An item of a kind with purpose "internal" emails the
    // workspace's own team each time its trigger fires.
    // - item_approvals is made again with 'internal' among its purposes, and
    //   `team`: who is told (fixed addresses and roles) and the email's
    //   subject and text as the ask froze them, as JSON; NULL for any other
    //   item. Every row is copied as it is.
    // - team_sends: one row per notice and recipient, claimed before the
    //   email goes, unique on the approval, the event and the address, so an
    //   event delivered twice tells no one twice. It keeps the address and
    //   how it ended, never the email (no contact's details stay in it).
    name: "0058_internal",
    statements: [
      `ALTER TABLE item_approvals RENAME TO item_approvals_0056`,
      `CREATE TABLE item_approvals (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        plugin TEXT NOT NULL,
        digest TEXT NOT NULL,
        purpose TEXT NOT NULL CHECK (purpose IN ('marketing', 'transactional', 'internal')),
        business TEXT NOT NULL,
        recipients INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'active', 'rejected', 'expired', 'withdrawn', 'changed', 'replaced')),
        reason TEXT,
        created_at TEXT NOT NULL,
        approved_at TEXT,
        ended_at TEXT,
        ended_by TEXT,
        sender TEXT,
        on_trigger TEXT,
        flow TEXT,
        track_clicks INTEGER NOT NULL DEFAULT 0,
        track_opens INTEGER NOT NULL DEFAULT 0,
        team TEXT
      )`,
      `INSERT INTO item_approvals (id, item_id, kind, plugin, digest, purpose, business, recipients, state, reason, created_at, approved_at, ended_at, ended_by, sender, on_trigger, flow, track_clicks, track_opens)
        SELECT id, item_id, kind, plugin, digest, purpose, business, recipients, state, reason, created_at, approved_at, ended_at, ended_by, sender, on_trigger, flow, track_clicks, track_opens FROM item_approvals_0056`,
      `DROP TABLE item_approvals_0056`,
      `CREATE INDEX item_approvals_item ON item_approvals (item_id, state)`,
      `CREATE INDEX item_approvals_plugin ON item_approvals (plugin, state)`,
      `CREATE TABLE team_sends (
        id TEXT PRIMARY KEY,
        approval_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        plugin TEXT NOT NULL,
        event_id TEXT NOT NULL,
        address TEXT NOT NULL,
        user_id TEXT,
        status TEXT NOT NULL CHECK (status IN ('sending', 'sent', 'skipped', 'failed', 'unknown')),
        reason TEXT,
        provider_ref TEXT,
        created_at TEXT NOT NULL,
        at TEXT,
        UNIQUE (approval_id, event_id, address)
      )`,
      `CREATE INDEX team_sends_item ON team_sends (item_id, created_at)`,
    ],
  },
  {
    // Issue #375: sign-in with outside providers (signin.ts, docs/kernel.md
    // section 37).
    // - users.joined_at: when the person first had a way to sign in (set a
    //   password or linked a provider). NULL while invited. Everyone with a
    //   password today has joined.
    // - signin_providers: the providers an Owner added, each as data (an
    //   OpenID Connect issuer, or OAuth 2.0 addresses and a field map). The
    //   client secret is in the vault, never here. trust_emails: whether a
    //   confirmed email of an account not linked to anyone finds a person.
    // - user_logins: a person's linked provider account, by the provider's
    //   stable subject id. One account per provider and person, and one
    //   person per account.
    // - signin_used: the sign-ins that came back, by the hash of their
    //   state, so a replayed callback is refused. Nothing is stored when a
    //   sign-in starts (its state, nonce and PKCE verifier are in a sealed
    //   cookie); the cron deletes a row once its sign-in could no longer
    //   come back.
    // - signin_settings: whether password sign-in is allowed.
    name: "0059_signin_providers",
    statements: [
      `ALTER TABLE users ADD COLUMN joined_at TEXT`,
      `UPDATE users SET joined_at = created_at WHERE pw_hash IS NOT NULL`,
      `CREATE TABLE signin_providers (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        config TEXT NOT NULL,
        client_id TEXT NOT NULL,
        trust_emails INTEGER NOT NULL,
        enabled INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL
      )`,
      `CREATE TABLE user_logins (
        provider_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        user_id TEXT NOT NULL,
        email TEXT,
        linked_at TEXT NOT NULL,
        PRIMARY KEY (provider_id, subject),
        UNIQUE (user_id, provider_id)
      )`,
      `CREATE TABLE signin_used (
        state_hash TEXT PRIMARY KEY,
        expires_at TEXT NOT NULL
      )`,
      `CREATE INDEX signin_used_expires ON signin_used (expires_at)`,
      `CREATE TABLE signin_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        passwords INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL
      )`,
    ],
  },
  {
    // Issue #406: an MCP client that signed in with OAuth (mcp-oauth.ts) has
    // a row in mcp_tokens like a token, with client_id set to its OAuth
    // client id (NULL for a token made on the MCP tokens page). Its
    // token_hash is "oauth:" and the row id, never the hash of a token, so
    // no bearer token finds it. Every place that revokes a user's tokens
    // (disable, sign-in recovery, restore) so ends their OAuth grants too.
    name: "0060_mcp_oauth",
    statements: [`ALTER TABLE mcp_tokens ADD COLUMN client_id TEXT`],
  },
  {
    // Issue #433: when the last restore over this workspace started removing
    // its data (backups.ts emptyStep). A Workflow instance that started
    // before it never goes on (restore-guard.ts guardSteps), and a keyed
    // plugin workflow started after it is a new run (workflows.ts startRun).
    // Never pruned, unlike backup_runs.
    name: "0061_restore_removed",
    statements: [`ALTER TABLE backup_settings ADD COLUMN restore_removed_at TEXT`],
  },
  {
    // Issue #436: the last items a plugin's list gave (lists.ts), for the
    // list sections of flow emails. A cache, one row per list and
    // declaration: items and ok_at are the last call that worked (null
    // before one did), tried_at the last call started, which one caller
    // claims at a time.
    name: "0062_list_cache",
    statements: [
      `CREATE TABLE list_cache (
        key TEXT PRIMARY KEY,
        items TEXT,
        ok_at TEXT,
        tried_at TEXT NOT NULL
      )`,
    ],
  },
  {
    // Issue #461: how long each link of a share approval works, in minutes,
    // as its ask froze it (15 to 30 days). The link's expiry is checked
    // against it when the link is served, so a token signed for longer than
    // its approval allows is refused.
    name: "0063_share_minutes",
    statements: [`ALTER TABLE approval_shares ADD COLUMN minutes INTEGER NOT NULL DEFAULT 15`],
  },
  {
    // Issue #224: an Owner's removal of a suppression entry (suppression.ts)
    // is kept for good, as the do-not-contact list's removals are: who, when,
    // the reason and the fingerprint, never the address. The entry's own
    // removed_at and removed_by are cleared when the same reason is reported
    // again.
    name: "0064_suppression_removals",
    statements: [
      `CREATE TABLE suppression_removals (
        id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        channel TEXT NOT NULL CHECK (channel = 'email'),
        reason TEXT NOT NULL CHECK (reason IN ('hard_bounce', 'complaint')),
        listed_at TEXT NOT NULL,
        removed_by TEXT NOT NULL,
        removed_at TEXT NOT NULL
      )`,
      `CREATE INDEX suppression_removals_at ON suppression_removals (removed_at)`,
    ],
  },
  {
    // A design kit is a third slot of appearance, whose CHECK named two: the
    // table is made again without one (appearance.ts knows the slots).
    // mcp_tokens.may_build: whether an AI app's connection may add and change
    // plugins, or is for daily work only. What was connected before keeps
    // what it could do.
    name: "0065_design_kit",
    statements: [
      `CREATE TABLE appearance_next (
        slot TEXT PRIMARY KEY,
        plugin TEXT NOT NULL,
        set_by TEXT NOT NULL,
        set_at TEXT NOT NULL
      )`,
      `INSERT INTO appearance_next SELECT slot, plugin, set_by, set_at FROM appearance`,
      `DROP TABLE appearance`,
      `ALTER TABLE appearance_next RENAME TO appearance`,
      `ALTER TABLE mcp_tokens ADD COLUMN may_build INTEGER NOT NULL DEFAULT 1`,
    ],
  },
];

// Issue #294: the steps before 0043_schema were folded into it. Their names
// sort before it, so a database that recorded them is not "ahead". A database
// that recorded the last of them (0042, in every release from 0.11.0) has
// exactly the tables 0043_schema makes, so migrate() records 0043_schema there
// without running it. A database that stopped part way through them is
// refused before anything is written (SchemaBehindError), with a 503 like a
// database that is ahead.
const BASELINE = "0043_schema";
const LAST_FOLDED = "0042_";

// The database holds migrations this kernel does not know.
export class SchemaAheadError extends Error {
  readonly unknown: string[];
  constructor(unknown: string[]) {
    super(`the database has kernel migrations this version does not know (${unknown.join(", ")}); was opensignoff rolled back?`);
    this.name = "SchemaAheadError";
    this.unknown = unknown;
  }
}

// The database recorded some of the folded steps but not the last one: it
// is from a release before 0.11.0.
export class SchemaBehindError extends Error {
  constructor() {
    super("the database is from before opensignoff 0.11.0 (it has some of the kernel migrations folded into 0043_schema, but not 0042); update to 0.12.0 first, or start a new database");
    this.name = "SchemaBehindError";
  }
}

// One migration run per database binding per isolate.
const ready = new WeakMap<object, Promise<void>>();

// Exported, with the list as a parameter, for the tests in
// scripts/identity.unit.test.ts.
export async function migrate(db: D1Database, migrations = KERNEL_MIGRATIONS): Promise<void> {
  await db.prepare("CREATE TABLE IF NOT EXISTS _kernel_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)").run();
  const applied = async () => new Set((await db.prepare("SELECT name FROM _kernel_migrations").all<{ name: string }>()).results.map((r) => r.name));
  const done = await applied();
  // Issue #131: a recorded migration this code does
  // not know means the database belongs to a newer kernel (the Worker was
  // rolled back; D1 was not). Stop before writing anything.
  const known = new Set(migrations.map((m) => m.name));
  const unknown = [...done].filter((n) => !known.has(n) && n > BASELINE).sort();
  if (unknown.length > 0) throw new SchemaAheadError(unknown);
  const folded = [...done].filter((n) => n < BASELINE);
  if (known.has(BASELINE) && !done.has(BASELINE) && folded.length > 0 && !folded.some((n) => n.startsWith(LAST_FOLDED))) throw new SchemaBehindError();
  if (known.has(BASELINE) && !done.has(BASELINE) && folded.some((n) => n.startsWith(LAST_FOLDED))) {
    await db.prepare("INSERT OR IGNORE INTO _kernel_migrations (name, applied_at) VALUES (?, ?)").bind(BASELINE, new Date().toISOString()).run();
    done.add(BASELINE);
  }
  for (const m of migrations) {
    if (done.has(m.name)) continue;
    // A D1 batch runs as one transaction.
    try {
      await db.batch([
        ...m.statements.map((s) => db.prepare(s)),
        db.prepare("INSERT OR IGNORE INTO _kernel_migrations (name, applied_at) VALUES (?, ?)").bind(m.name, new Date().toISOString()),
      ]);
    } catch (err) {
      // A CREATE TABLE or ADD COLUMN fails if another isolate applied the
      // same migration since `done` was read.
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

// Test-only (query-count.ts): a wrapper of a binding whose schema is
// applied counts as applied, so wrapping runs no migration.
export function shareReadiness(from: D1Database, to: D1Database): void {
  const p = ready.get(from);
  if (p) ready.set(to, p);
}

export const SCHEMA_AHEAD_TEXT = "opensignoff is unavailable: its database is newer than this version. Please try again later.\n";
export const SCHEMA_BEHIND_TEXT = "This database is from before 0.11.0. Update to 0.12.0 first, or start a new database.\n";

// The schema guard at the kernel's three doors: the kernel API, /mcp and the
// public router (api.ts, mcp.ts, public-site.ts), in both modes. When the
// database is ahead of this code, or from before 0.11.0 (SchemaBehindError),
// it answers a plain 503 and logs why, before any handler runs, so nothing is
// written; null otherwise. Other database
// errors are not answered here: the handler meets them as before.
export async function schemaRefusal(env: Pick<KernelEnv, "DB">): Promise<Response | null> {
  try {
    await database(env);
    return null;
  } catch (err) {
    if (!(err instanceof SchemaAheadError) && !(err instanceof SchemaBehindError)) return null;
    console.error(`opensignoff: refusing /api, /mcp and the public routes: ${err.message}`);
    return new Response(err instanceof SchemaAheadError ? SCHEMA_AHEAD_TEXT : SCHEMA_BEHIND_TEXT, {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" },
    });
  }
}
