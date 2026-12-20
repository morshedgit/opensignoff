# opensignoff

Open-source, AI-first alternative to GoHighLevel for small businesses. A slim kernel that extends itself: when a business needs something the platform lacks, the owner describes it and the AI builds a sandboxed plugin that looks native. Nothing goes live without a human sign-off. Built on Cloudflare.

**Read first:** if `notes.local.md` exists in the repo root, read it. It is a local file, never committed, with the owner's current direction and working notes.

**Update (2026-12-18):** embedded mode is removed (#385); standalone is the only way to run opensignoff. A release is an annotated tag on `main` (`docs/deploy.md` section 11); tags up to v0.22.0 on the old `release` branch are package builds, not source.

**Update (2026-12-11):** Contracts 0.3 and 0.4 are released as tags v0.3.0, v0.3.1 and v0.3.2 (the last two changed only the admin app's look and layout). Contract 0.3 (safe real sending) is per-action roles, Marketers approving sends, credential headers, read scopes on events, consent per purpose and channel, message purpose, plugin uninstall, the Cloudflare Email Service channel, sending limits, unsubscribe with a suppression list and signed provider events, and contact deletion on request. Phone numbers are kept in E.164 form (#183, #187). Contract 0.4 (the marketing suite) is contact fields declared by plugins, message templates, automations approved as a whole, segments, a sidebar with a Home page of cards, provider plugins described in the manifest, one-click unsubscribe headers, campaigns with one sign-off for a message to a segment, and marketing SMS with the kernel's opt-out line. The v0.1 acceptance demos (#8) are closed; the standalone v0.1 proof (#10, #15) is still open, and the handoff below is otherwise as of 2026-12-09.

**Status (2026-12-11):** every v0.1 build step plus two days of hardening is merged and tested locally (`npm test` as of 2026-12-09: 809 tests, 807 pass, 2 skipped, worker run on PR #120's head, merged unchanged as 72881cf; on main now 1350 tests, 1348 pass, 2 skipped, PR #204; the full run's test step now takes about 2 minutes, 125 s). Deployed to workers.dev; the live version is `main` at a5b1ab6 (redeployed 2026-12-09). The owner ran the two acceptance demos on the deployed workspace (issue #8, closed 2026-12-10: "demos were acceptable"); the post-deploy checks remain (#10, #15). See "Handoff" below.

## Handoff (2026-12-09)

- **Merged 2026-12-02:** platform spike (#1), plugin contract v0 (#2), loader and permissions (#3), kernel (#4), salon-walkin (#5), Astro shell (#6), MCP server (#7), deploy path and contract digest (#17), pre-demo MCP and approval fixes (#27). Design docs: `docs/spike.md`, `contract.md`, `loader.md`, `kernel.md`, `shell.md`, `mcp.md`, `deploy.md`.
- **Merged 2026-12-03:** shell sign-in, setup and token screens (#29, #33); users disable, session revoke, purge, rehash, login limits (#21, #35, #36, #38); approval follow-ups (#31); plugin log hardening (#25); event guard follow-ups with per-call stubs (#23); a 5-minute plugin call limit (#46, #48); visible failure for approved sends that time out (#50); approval outcomes (#52, PR #57); emoji joiners and hidden text (#18, #55); a flaky test (#54).
- **Merged 2026-12-04:** MCP `youRanIt` flag and unused import (#52, PR #59); per-plugin limits `cpuMs` 5000 and `subRequests` 500 per call (#15, PR #60; local workerd enforces neither, so #15 stays open until the `docs/deploy.md` section 6 probe passes on the deployed Worker); hosts and removed scopes hidden from non-Owners over MCP (#61, PR #63); partner 4xx/5xx is a failed send and the person who ran it is notified (#52, PR #64); `@types/node` 22.20.7 (#62, PR #65); test files run 3 at a time sized by free memory (#67, PR #69); `npm run test:affected` for the worker loop (#68, PR #70); review cleanups (#71, PR #72); line-ending-independent tests (#90, PR #91). Public pages (design `docs/public.md`, PR #66): deploy config outside the repo (#73, PR #85), contract 0.2 (#74, PR #88), kernel page sanitizer (#75, PR #87), forms on the consent screens (#84, PR #89), vars allowlist in the committed config (#86, PR #92).
- **Merged 2026-12-04 (public pages, continued):** shell sign-off card, preview frame and Pages view (#93, PR #96); the PublicSite entrypoint and public router (#77, PR #95); site forwarding snippet and setup guide (#79, PR #98); form endpoint (#78, PR #99).
- **Merged 2026-12-09:** indexed image lookup (#97, PR #103); Approve kept for pages with hidden characters (#100, PR #102); deploy-wide daily form cap (#101, PR #106); docs and Edge spike results (#104, PR #105); pages plugin (#80, PR #107); pages follow-ups (#111, PR #115); a refused plugin action shown as a failure (#108, PR #116); doc-only changes gated by `test:affected` and a `TEST_CONCURRENCY`-proof test (#113, #114, PR #117); only an Owner or Marketer can take a page down through a plugin, and the pages plugin installs with sign-off (#109, #110, PR #118); take-down follow-ups (#119, PR #121); faster slowest tests (#112, PR #120).
- **Merged 2026-12-11:** installer keeps the site's domains in `routes`, build check, complete custom-entry snippet (#151, #152, #150, PR #170); release v0.2.2 (PR #172); contract 0.3 begins with per-action roles and Marketers approving sends (#22, #165, PR #171); a credential's header and scheme (#14, PR #173); read scopes on emitted events (#12, PR #176); refused credential header list hardened (#174, PR #178); consent per purpose and channel and message purpose (#157, #161, PR #175; the core keeps no double opt-in and sends no confirmation, owner decision on #428); plugin uninstall with sign-off, kept data and reinstall choice (#166, PR #179); Cloudflare Email Service as the kernel's email channel (#156, PR #180); sending limits and a pending cap per plugin (#164, PR #181); unsubscribe link, suppression list and signed provider events (#162, PR #182); form event needs a contact read scope, scopes rechecked at delivery (#177, PR #184); contact deletion on request (#163, PR #185). Phone numbers in E.164 on every kernel write and lookup (#183, PR #187). Design docs: `docs/kernel.md` sections 11 and 17 to 20, `docs/contract.md` ("What 0.3 adds").
- **Merged 2026-12-11 (contract 0.4):** message templates with logic-less rendering in the ticket (#159, PR #188); contact fields declared by plugins and a tag index (#168, PR #191); do-not-contact removal by an Owner, template footer on the card, link check (#189, #190, PR #192); automations approved as a whole (#167, PR #193); segments, saved filters over contacts (#158, PR #196); sidebar sections and a Home page of cards (#154, PR #197); provider plugins described in the manifest (#155, PR #198); an automated message sent once when an event is delivered twice, and the plugin compiled at request time (#194, #195, PR #201); campaigns, one sign-off for a message to a segment (#160, PR #202); one-click List-Unsubscribe headers for email providers (#200, PR #203); marketing SMS with the kernel's opt-out line, only through a STOP-capable provider (#199, PR #204). Design docs: `docs/kernel.md` sections 21 to 26, `docs/contract.md` ("What 0.4 adds"). Last full `npm test` on main: 1350 tests, 1348 pass, 2 skipped (PR #204).
- **Deployed 2026-12-04** to workers.dev, first from `4f320d8` (the deploy ran 510 tests, 508 pass, 2 skipped), then redeployed from `04ab79a` with `--skip-tests` because a pass record existed for that exact tree. Redeployed 2026-12-09 from `a5b1ab6`. `/` 200, `/api/me` 401, test and spike routes 404, security headers present. The URL is not recorded here because it contains a personal name.
- **In flight:** nothing is being built. Contracts 0.3 and 0.4 are released as tags v0.3.0 to v0.3.2 on the `release` branch; the deployed standalone build is a5b1ab6, from before contracts 0.3 and 0.4. Public pages are in that build; before they go live: the owner's `deploy.local.json` and the post-deploy checks. #81 (browser spike): Edge done, Firefox and Safari still open.
- **Next for the manager:** what is left of the post-deploy checks in `docs/deploy.md` section 6. On #10: the 2-day wait (an instance started 2026-12-10), stub call latency and the 5-minute call limit. On #15: the probe ran on 2026-12-10 (subrequests enforced, the CPU limit not shown to be enforced); its two open points remain.
- **Open follow-ups:** #15 (deploy probe), #10, #81, #82. From contract 0.4, not done: the campaign open-tracking pixel (stored and shown on the card, but email is plain text so it does nothing), scheduling a campaign for later, segments over 10,000 contacts, and plugins making campaigns. #12, #14, #22 and #183 are done.
- **Not verified anywhere yet:** anything on deployed Cloudflare beyond the checks above, real 24-hour and 18-day sleeps, a real SMS or email channel (none is connected), claude.ai connectors, layout in a real browser beyond spot checks.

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
- Catalog (issue #343, `docs/catalog.md`): proposed plugins ship in `catalog/<name>/` (the bundle plus a `README.md` and `tests/`, both left out of the bundle). The kernel embeds them as data through a generated module (`scripts/catalog.ts`, never committed), so removing the folder breaks nothing. The Plugins screen's Catalog tab and MCP `list_catalog` list them; an install, an update or a switch from the workspace's own version is a normal sign-off.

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
- **Keep the kernel slim.** If something can be a plugin, it is a plugin. Push back on adding features to the core.
- The plugin contract is the product's main API. Change it deliberately and version it.
- Look up current Cloudflare docs before using Dynamic Workers, Facets, Workflows or Agents SDK APIs; several are beta and signatures move.
- Write tests for the plugin loader, permission enforcement and the approval paths before adding modules.
- `npm test` runs test files up to 3 at a time through `scripts/run-tests.ts` (issue #67); it picks fewer when free memory is short, and `TEST_CONCURRENCY=1` forces one at a time. A test file that starts a runtime must use `startKernel` (random port, no persisted state), so files never share one.
- Workers use `npm run test:affected` while working (issue #68): `scripts/affected-tests.ts` picks the test files that changed, import a changed file (directly or through other files) or name its path in a string, plus an always-run list; a change under `worker/`, `plugins/`, `catalog/` (not its tests) or `scripts/probes/` picks every test that uses the harness or the kits (they reach the Worker and plugins by name, not by import), and `src/` or `scripts/build-shell.ts` adds `shell.test.ts`; prints each with the reason, and hands them to `scripts/run-tests.ts`. It runs every test when unsure (package.json, the lockfile, a tsconfig, wrangler.jsonc, the harness and kits, `contract/`, a deleted or renamed file, an unknown file type). It skips the shell build and `tsc`. The full `npm test` still runs once before the PR and gates the merge. A change that touches only `.md` files is the exception: `npm run test:affected` on the committed tree gates it, and the PR says so.
- Do not narrow or reorder the vision in section 1 without asking the owner.

## 9. Naming and positioning

- Repo: `opensignoff`
- GitHub description: "Open-source, AI-first alternative to GoHighLevel for small businesses. A slim kernel that extends itself with AI-generated plugins, and nothing goes live without your sign-off. Built on Cloudflare."
- Suggested topics: `crm`, `marketing-automation`, `ai-agents`, `cloudflare-workers`, `plugin-system`, `human-in-the-loop`
- Add "(early development)" to the description until the v0.1 demos work.
