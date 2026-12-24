# opensignoff

Open-source, AI-first alternative to GoHighLevel for small businesses. A slim kernel that extends itself: when a business needs something the platform lacks, the owner describes it and the AI builds a sandboxed plugin that looks native. Nothing goes live without a human sign-off. Built on Cloudflare.

**Read first:** `notes.local.md` in the repo root (gitignored, never committed) holds the owner's current direction, decisions, status, the manager handoff and anything private. Read it if it exists. Keep status, handoff, deploy and private notes there, not here.

**Owner:** the maintainer (GitHub: morshedgit). The vision below is the source of truth. Where this file records a critique, it is a risk to design around, not a reason to change the vision.

---

## 1. The vision (do not dilute)

**A slim kernel, expanded entirely through a plugin system, where AI generates the plugins.**

- The **kernel** is small and rigid. It owns security, data integrity and execution, and nothing else.
- **Everything else is a plugin**, including the built-in features. First-party modules and AI-generated plugins use the same contract.
- **The AI plugin engine is the customization mechanism.** Without it there is no customization, and the product has no reason to exist. It is core, not a later phase.
- **AI-first orchestration:** every kernel capability and every plugin action is addressable by the agent, so an owner can ask for a cross-module outcome in plain language.
- **Human sign-off:** anything that publishes, sends, spends or installs waits in an approval queue.

Standard SaaS serves the average business and fails at the hyper-specific workflows where SMBs lose money. opensignoff's answer is that the platform invents the missing feature on demand.

## 2. The kernel (six pillars)

1. **Identity, workspace and secret vault.** Logins, roles (Owner, Marketer, Staff), domain routing, encrypted vault for third-party keys and OAuth tokens. Plugins never see raw secrets: outbound calls go through a core HTTP gateway that enforces a domain allowlist and injects auth. *Workers (Hono), KV, D1.*
2. **Universal business graph.** Canonical Contacts, Companies, Deals/Orders and one chronological activity timeline. Plugins write through core RPC stubs (`core.crm.upsertContact`, `core.crm.appendHistory`) so every source enriches the same profile. *D1, R2.*
3. **Durable execution, events and approval queue.** Event bus (plugins emit events that become workflow triggers), durable workflows and cron, the human-in-the-loop approval queue, and a notification bus (`core.notify`). *Workflows, Queues, Cron Triggers.*
4. **Sandboxed plugin runtime and native UI shell.** Plugins run in isolated V8 sandboxes via Dynamic Workers, with no network by default and only the RPC stubs their manifest declares. Each plugin gets its own SQLite database via Durable Object Facets; plugins never alter the core schema. Plugins output declarative UI JSON built from core components (Form, DataTable, Kanban, StatCard, ApprovalCard) that the Astro + TypeScript shell renders in the browser (no framework; see `docs/shell.md`). *Dynamic Workers, DO Facets, Static Assets, R2.*
5. **AI orchestrator and plugin builder.** Orchestrator mode: the agent writes small typed scripts against the core API (Code Mode). Builder mode: generate, validate, preview in a sandbox, version, one-click rollback. *Agents SDK, AI Gateway, Vectorize.*
6. **Edge telemetry and asset delivery.** Public pages, forms, media, cookie-less analytics and UTM attribution tied to CRM deals. *Workers, KV, R2, Analytics Engine.*

## 3. The plugin contract

Every plugin, human-written or AI-generated, is the same bundle (contract v0, defined in `contract/v0/` and explained in `docs/contract.md`):

```
plugins/<name>/
├── manifest.json        # contractVersion, name, version, author, scopes, http hosts, actions, events, workflows
├── migrations/
│   └── 0001_init.sql    # ordered, append-only SQL for the plugin's own SQLite database
├── ui.json              # declarative UI pages from core components
└── worker.ts            # sandboxed handlers; imports contract types only, no npm packages
```

Changed from the original four-file design on 2026-12-02: `schema.sql` became numbered migrations because plugin data survives a code update; the manifest declares actions (so the AI can call them over MCP), allowed web hosts and workflow steps; approvers must be workspace users in v0.1.

- Git sync: connect a private repo once; the platform commits the bundle on every AI change, and a push to main updates the live plugin.
- Marketplace: publish strips private data and opens a PR to a public registry; installs go through a permission consent screen.
- "Fork with AI": install a community plugin, then ask the AI to adapt it.
- Catalog (issue #343, `docs/catalog.md`): proposed plugins ship in `catalog/<name>/` (the bundle plus a `README.md` and `tests/`, both left out of the bundle). The kernel embeds them as data through a generated module (`scripts/catalog.ts`, never committed), so removing the folder breaks nothing. The Catalog page (an entry of the menu's Plugins area) and MCP `list_catalog` list them; an install, an update or a switch from the workspace's own version is a normal sign-off.

## 4. Proposed build order (the owner decides; this is a suggestion)

This matches **Option A** from the RFC: prove the self-extending engine first.

**v0.1: kernel + plugin runtime + AI builder**
- Pillars 1–3 at minimum viable depth: auth and vault, contacts plus timeline, events, durable workflows, approval queue, notify.
- Pillar 4: load a four-file bundle into a Dynamic Worker, give it a Facet database, render its `ui.json`.
- Pillar 5: builder mode generates a working plugin from a sentence, previews it, and installs it after approval.

**Two acceptance demos**
1. **Generated plugin:** "People drop in for nails and I have no way to add them and follow up." Result: a `salon-walkin` plugin with a check-in form and history table that upserts the contact, stores the nail shade in its own database, and starts a workflow (24-hour aftercare message, 18-day refill reminder).
2. **Ad-hoc orchestration:** "For this holiday campaign, get approval from <person> on the designs." Result: the agent resolves the person and the assets, adds an approval step, the workflow waits days, and publish stays blocked until sign-off. Handle no reply, rejection, and "change this".

**After v0.1, each as a first-party plugin on the same contract:** website/CMS and landing pages, sales pipeline, email marketing and visual workflows, paid ads manager, analytics and attribution. Then git sync, marketplace, and migration plugins (WordPress, Mailchimp).

## 5. Risks to design around

These came out of the critique. They are engineering constraints, not vetoes.

1. **Generated plugins become unowned production software.** A non-technical owner cannot debug one. Design in from the start: generated tests per plugin, a plain-English run log, failure alerts, and version rollback.
2. **Prompt injection.** The sandbox limits what code can touch, not what a legitimately permissioned plugin can be talked into. Treat inbound text (replies, voice notes, PDFs, imports, approver comments) as data, never as instructions. Keep permission scopes narrow and show them plainly at install.
3. **Approval fatigue.** One-tap approval of an AI-written summary becomes rubber-stamping. Show the real diff and the real assets.
4. **First-party modules on the same contract.** Rich editors (drag-and-drop page builder, email builder) may not fit the declarative UI. EmDash hit this: its plugins with custom admin UI run unsandboxed. Decide early whether the contract grows a trusted tier or the component library grows richer.
5. **Gatekeepers.** Ads, SMS and WhatsApp need platform review or sender registration; email in Canada falls under CASL. Self-hosting versus a shared OAuth app is an open question for those channels.
6. **Customer and distribution.** Non-technical owners will not self-host. Likely path: the owner hosts for their own agency clients first, other agencies next.
7. **Incumbents.** GoHighLevel has prompt-built pages, emails, workflows and draft-then-approve ads, and App Studio for prompt-built apps (developers only, early access, no scheduled jobs). The gap opensignoff targets is owner-facing customization with scheduling, approvals and full system context.

## 6. Facts checked during planning (re-verify before relying on them)

Checked 1–2 Dec 2026. These products change quickly.

**Cloudflare**
- Dynamic Workers: Workers Paid only; billed per unique Dynamic Worker created per day plus requests and CPU.
- Durable Object Facets: open beta since April 2026; each facet gets its own SQLite database under a supervisor Durable Object.
- Workflows: `step.waitForEvent` supports human-in-the-loop pauses with timeouts up to 365 days. The Agents SDK documents a `waitForApproval` pattern.
- Analytics Engine: sampled, three-month retention. Fine for traffic charts; keep attribution that must be exact or long-lived in D1.
- EmDash (Cloudflare's open-source CMS, MIT, 1.0 in Sept 2026): isolate-sandboxed plugins with capability manifests, a plugin registry, and a WordPress importer for media and taxonomies. Closest prior art for the plugin system; study it before designing the manifest and permission model.

**GoHighLevel**
- Ask AI builds funnels/pages, email campaigns (beta), sequences (Labs), workflows, and Meta/Google ad campaigns as separate flows. No single cross-module plan with one approval was found documented.
- Custom Objects: 10 per location, all plans.
- App Studio: Labs early access for developers, private sub-account apps, request- and webhook-based only.
- Official MCP server lets Claude / ChatGPT act on a sub-account.
- Plans: $97 / $297 / $497 per month per agency account.

**Other**
- X API moved to pay-per-use billing in Feb 2026; cost any polling design per call.

## 7. Project setup

- License AGPL-3.0. Astro + TypeScript, no Vite plugin and no Vitest; tests are plain Node scripts (`node --test`).
- MCP first: the platform holds no LLM key. The owner's own AI client works through the MCP server; an in-app chat may come later on the same tools.
- Cloudflare Workers Paid; deploys are allowed. Secrets are set by the owner in their own terminal, never in an agent session.
- Changes to a live site go through a pull request that the owner merges.
- The owner's direction and the reasoning behind past choices are in the local `notes.local.md` (see the top of this file). Past choices are pointers that can be wrong, not rules.

## 8. Working conventions for this repo

- TypeScript, Astro (shell), Cloudflare Workers, Hono, D1, Workflows, Dynamic Workers. Wrangler for local dev and deploy. No Vite plugin, no Vitest.
- **Public repo.** Never commit names other than `morshedgit`, secrets, tokens, `.env` or `.dev.vars`. Commits are authored as `morshedgit <morshedgit@users.noreply.github.com>`.
- **Principles and playbooks.** `docs/principles.md` has the ten rules plugins and screens follow; `docs/playbooks/` has how to build, review and change things. `node scripts/sandbox.ts <plugin folder> --shots <folder>` starts the test copy (made-up data, already signed in) and takes pictures.
- **Keep the kernel slim.** If something can be a plugin, it is a plugin. Push back on adding features to the core.
- The plugin contract is the product's main API. Change it deliberately and version it.
- Look up current Cloudflare docs before using Dynamic Workers, Facets, Workflows or Agents SDK APIs; several are beta and signatures move.
- Write tests for the plugin loader, permission enforcement and the approval paths before adding modules.
- `npm test` runs test files up to 3 at a time through `scripts/run-tests.ts` (issue #67); it picks fewer when free memory is short, and `TEST_CONCURRENCY=1` forces one at a time. A test file that starts a runtime must use `startKernel` (random port, no persisted state), so files never share one.
- Workers use `npm run test:affected` while working (issue #68): `scripts/affected-tests.ts` picks the test files that changed, import a changed file (directly or through other files) or name its path in a string, plus an always-run list; a change under `worker/`, `plugins/`, `catalog/` (not its tests) or `scripts/probes/` picks every test that uses the harness or the kits (they reach the Worker and plugins by name, not by import), and `src/` or `scripts/build-shell.ts` adds `shell.test.ts`; prints each with the reason, and hands them to `scripts/run-tests.ts`. It runs every test when unsure (package.json, the lockfile, a tsconfig, wrangler.jsonc, the harness and kits, `contract/`, a deleted or renamed file, an unknown file type). It skips the shell build and `tsc`. The full `npm test` still runs once before the PR and gates the merge. A change that touches only `.md` files is the exception: `npm run test:affected` on the committed tree gates it, and the PR says so.
- Standalone is the only way to run opensignoff (embedded mode was removed, #385).
- A release is an annotated tag on `main` (`docs/deploy.md` section 11).
- Nothing in the repo, issues, PRs or commits may name or describe a private deployment, a private project that uses opensignoff, or who asked for a feature. Fixtures use example.com.
- Do not narrow or reorder the vision in section 1 without asking the owner.

## 9. Naming and positioning

- Repo: `opensignoff`
- GitHub description: "Open-source, AI-first alternative to GoHighLevel for small businesses. A slim kernel that extends itself with AI-generated plugins, and nothing goes live without your sign-off. Built on Cloudflare."
- Suggested topics: `crm`, `marketing-automation`, `ai-agents`, `cloudflare-workers`, `plugin-system`, `human-in-the-loop`
- Add "(early development)" to the description until the v0.1 demos work.
