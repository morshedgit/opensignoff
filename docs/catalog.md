# The plugin catalog (issue #343)

The catalog is a set of proposed plugins shipped in this repo under `catalog/`. The app lists them on the Catalog page (the Catalog entry of the menu's Plugins area), and an AI client lists them over MCP. Nothing in the catalog is installed by itself: an install, an update and a switch to the catalog's version each go through the normal sign-off card.

A catalog plugin is an ordinary plugin. It uses the same contract (`contract/v0`, docs/contract.md) and nothing a generated plugin could not use. The kernel runs it exactly as it runs a plugin an AI client wrote.

## 1. Layout

```
catalog/<name>/
├── manifest.json        # the plugin's name is the folder's name
├── migrations/          # if it has a database; append-only, as for any plugin
├── ui.json
├── worker.ts
├── icon.svg | icon.png  # optional
├── experiences/         # optional, as for any plugin
├── README.md            # not part of the bundle
└── tests/<name>.test.ts # not part of the bundle
```

`README.md` and `tests/` stay out of the bundle. Every other file is the bundle, read with LF line endings (`.gitattributes` keeps them LF on every checkout), so the same files give the same bundle hash everywhere.

The first eight are automations, campaigns, forms, landing-pages, media-library (shown as "Media Import"), segments, templates (shown as "Email Templates") and dark-look (a theme and layout: near-black and zinc greys, a cyan accent, Geist type). site-hooks ("Site hooks", issue #344) followed: a website's own forms save contacts and consent through the inbound endpoint, and automations (from 2.7) can start each time a hook is sent. From 1.1 (issue #350) a hook can answer the visitor at once with a message, a page on the site, or a file through a share link (docs/kernel.md section 33), once an Owner or a Marketer approved the hook. backup-google-drive ("Backup to Google Drive", issue #352) is a backup destination (docs/contract.md section 7c): it keeps the encrypted backups in one Google Drive folder it makes, with the `drive.file` scope, resumable uploads in chunks of 4 MiB, and a Google key that is an OAuth 2.0 client the kernel refreshes. backup-s3 ("Backup to S3-compatible storage", issue #353) is a backup destination too: the encrypted backups go to a bucket on Cloudflare R2 in another account, Backblaze B2, Amazon S3 or Filebase, at a place (`<address>/<bucket>[/<folder>]`) an Owner approves, with a key of kind `s3-sigv4` the core signs with. transactional-email ("Transactional Email", issue #407) emails each person their own message, filled in from their contact and three details it keeps on contacts (a personal link, a code, details): a triggered email (`approval.purpose: "transactional"` with `on` a tag added, a contact added or changed, a form sent, or a Site hooks call) or an email to a list (`audience`), each approved once and sent once per person. It needs no marketing consent and must carry no promotions; hard bounces and the per-person daily limit still apply.

## 2. How the kernel gets it

`scripts/catalog.ts` reads `catalog/` and writes `worker/kernel/catalog-data.ts`, a generated module that is not committed (`.gitignore`). It holds each plugin's name, bundle and README as data. The shell build (`npm run build`) and the test harness (`startKernel`) write it before the Worker is bundled.

The engine does not depend on the folder. Without `catalog/`, the module is an empty list: the Catalog page says "This release has no catalog.", `list_catalog` returns nothing, and everything else works as before. No kernel file imports `catalog/` itself, and `scripts/catalog.test.ts` checks both.

## 3. What an installed plugin is to the catalog

Plugins are matched by name. For each catalog plugin the kernel works out one of four states, from bundle hashes alone (`worker/kernel/catalog-state.ts`):

| State | Shown as | Offer (Owner) |
|-------|----------|---------------|
| `available` | Not installed | Install |
| `catalog` | Installed from the catalog | none |
| `update` | Update available | Update to the new version |
| `own` | Installed, your own version; or Your own version, based on catalog X | Switch to the catalog version |

- The hash is the supervisor's: SHA-256 over the bundle's sorted files.
- Whenever an install or upgrade is requested from the catalog, the kernel records the catalog bundle's hash and version in D1 (`catalog_bundles`). An installed bundle whose hash is recorded follows that catalog version. If the catalog now ships a newer version, the state is `update`.
- Any other installed bundle is the workspace's own. Examples: a same-name plugin installed before the catalog existed, or a catalog plugin changed in the workspace since. Its "based on" version comes from the plugin's version history: the newest earlier version whose hash is recorded.

## 4. Install, update and switch

Only an Owner asks, from the Catalog page (`POST /api/catalog/<name>/request`) or over MCP (`request_install` with `catalog: "<name>"`). The kernel builds the request from its own copy of the bundle, never from a caller's files.

- **Install:** the normal install card, with its consent screen. Its title ends "from the catalog", and a notice says the version comes from the opensignoff catalog. If the name has data kept from an uninstall, the request carries `keptData` (`restore` or `clean`), as any install does.
- **Update** (from an earlier catalog version): the normal upgrade card, with every changed file shown as a diff.
- **Switch** (from the workspace's own version): the same upgrade card. Its title says "Switch <name> <version> to the catalog version <version>, replacing this workspace's own version". Its notice says plainly that approving replaces the plugin's code, pages and settings with the catalog's, so any change made in the workspace is lost, and that the files below show every difference. The plugin's data is kept in every case, and Rollback can restore the earlier code.

The kernel refuses a request, with the reason shown on the tab and over MCP, when:

- a request for that plugin already waits (409);
- the installed version is not lower than the catalog's (409). An upgrade must raise the version.
- the workspace's version added migrations the catalog's does not have, or changed one they share (409). Migrations are append-only, so taking the catalog's version would drop them. The reason says what to do instead: ask an AI client to apply the catalog's changes on top of the workspace's version and request that as a normal upgrade, keeping the workspace's migrations.

The kernel never installs or upgrades a catalog plugin by itself. A newer catalog in a new release only changes the state to "Update available".

### Plugins that work together (issue #349)

A catalog plugin that uses another's kinds or events says so in its manifest's `uses` (docs/contract.md section 3), as any plugin must:

| Plugin | Uses |
|--------|------|
| campaigns | templates (`templates.template`, required), segments (`segments.segment`, required) |
| automations | templates (`templates.template`, required: a flow's emails are templates), landing-pages (`landing-pages.page`), segments (`segments.segment`), campaigns (`campaigns.campaign`) |
| transactional-email | site-hooks (`site-hooks.received`, optional: a hook call can trigger a message) |
| dark-look | campaigns, templates, automations, segments, landing-pages and media-library, the kinds and Home cards its layout places (optional) |

The Catalog page shows each plugin's "Works with" (installed or not, required or not) and "Used by" (the installed plugins, and the catalog's others that are not installed). Installing one whose required plugin is missing is allowed, so the order does not matter; its install card says so plainly and offers to request each missing catalog plugin too, each its own ticket. Uninstalling one that others use, and an update that removes what they use, say so on the card. `list_catalog` gives the same as `uses` and `usedBy`.

## 5. Proposing a plugin

Open a pull request that adds `catalog/<name>/` with the files above. The review rules:

1. **Generic.** It solves a need many small businesses share. No business data: no real names, domains, email addresses, phone numbers, brands, customer data, or ids of a workspace's files, things or contacts. Examples use `example.com` (or `example.org`, `example.net`, `example.test`). Public image hosts such as unsplash.com and pexels.com, and Google's Drive API and token hosts (`www.googleapis.com`, `oauth2.googleapis.com`), and the addresses of public storage services (Cloudflare R2's and Backblaze B2's only as wildcards such as `*.r2.cloudflarestorage.com`, Amazon S3's and Filebase's shared endpoints), are fine in `allowedHosts`.
2. **Nothing special.** It passes `validate` for the current contract and uses nothing a generated plugin couldn't: no kernel change made for it, no trusted tier.
3. **Narrow permissions.** Every scope is one the plugin needs. The README names each scope in backticks with why it is needed.
4. **The README** starts with `# <Display name>` and a paragraph on what the plugin does. It has a `## Permissions` section and a `## What it sends or publishes` section, which says what goes out and that it waits for a sign-off (or "Nothing").
5. **Tests.** `catalog/<name>/tests/<name>.test.ts` checks that the bundle validates, that it previews in the sandbox (`preview_plugin`), that it installs from the catalog, and a few of its behaviours, including at least one refusal. `scripts/catalog-kit.ts` (`catalogTestKernel`) starts a kernel with the plugin installed through the catalog path. `npm test` runs these files.
6. **Author.** `"author": { "name": "opensignoff catalog", "url": "https://github.com/morshedgit/opensignoff" }`.
7. **Dependencies.** Every other plugin's kind or event it refers to is in `uses`, with `required: true` for one it cannot work without (the validator refuses a reference that is not listed, rule 2).
8. **Changing a catalog plugin:** raise its version, and only append migrations. Workspaces that installed it from the catalog then see "Update available". Workspaces that run their own version see the switch offer, or the reason it is refused.

`scripts/catalog.test.ts` checks rules 1 (generically), 2, 4, 5 and 6 for every folder.
