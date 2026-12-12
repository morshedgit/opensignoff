# opensignoff

Open-source, AI-first alternative to GoHighLevel for small businesses. A slim kernel that extends itself: when a business needs something the platform lacks, the owner describes it and the AI builds a sandboxed plugin that looks native. Nothing goes live without a human sign-off. Built on Cloudflare.

**Read first:** if `notes.local.md` exists in the repo root, read it. It is a local file, never committed, with the owner's current direction and working notes.

**Update (2026-12-11):** embedded mode (#125) is released as v0.2.0, v0.2.1 and v0.2.2 (tags on the `release` branch) and runs on the owner's own site; v0.2.2 fixes the installer outage (#151, #152). Contracts 0.3 and 0.4 are released as tags v0.3.0, v0.3.1 and v0.3.2 (the last two changed only the admin app's look and layout). Contract 0.3 (safe real sending) is per-action roles, Marketers approving sends, credential headers, read scopes on events, consent per purpose and channel with double opt-in, message purpose, plugin uninstall, the Cloudflare Email Service channel, sending limits, unsubscribe with a suppression list and signed provider events, and contact deletion on request. Phone numbers are kept in E.164 form (#183, #187). Contract 0.4 (the marketing suite) is contact fields declared by plugins, message templates, automations approved as a whole, segments, a sidebar with a Home page of cards, provider plugins described in the manifest, one-click unsubscribe headers, campaigns with one sign-off for a message to a segment, and marketing SMS with the kernel's opt-out line. The v0.1 acceptance demos (#8) are closed; the standalone v0.1 proof (#10, #15) is still open, and the handoff below is otherwise as of 2026-12-09.

**Status (2026-12-11):** every v0.1 build step plus two days of hardening is merged and tested locally (`npm test` as of 2026-12-09: 809 tests, 807 pass, 2 skipped, worker run on PR #120's head, merged unchanged as 72881cf; on main now 1350 tests, 1348 pass, 2 skipped, PR #204; the full run's test step now takes about 2 minutes, 125 s). Deployed to workers.dev; the live version is `main` at a5b1ab6 (redeployed 2026-12-09). The owner ran the two acceptance demos on the deployed workspace (issue #8, closed 2026-12-10: "demos were acceptable"); the post-deploy checks remain (#10, #15). See "Handoff" below.

## Handoff (2026-12-09)

- **Merged 2026-12-02:** platform spike (#1), plugin contract v0 (#2), loader and permissions (#3), kernel (#4), salon-walkin (#5), Astro shell (#6), MCP server (#7), deploy path and contract digest (#17), pre-demo MCP and approval fixes (#27). Design docs: `docs/spike.md`, `contract.md`, `loader.md`, `kernel.md`, `shell.md`, `mcp.md`, `deploy.md`.
- **Merged 2026-12-03:** shell sign-in, setup and token screens (#29, #33); users disable, session revoke, purge, rehash, login limits (#21, #35, #36, #38); approval follow-ups (#31); plugin log hardening (#25); event guard follow-ups with per-call stubs (#23); a 5-minute plugin call limit (#46, #48); visible failure for approved sends that time out (#50); approval outcomes (#52, PR #57); emoji joiners and hidden text (#18, #55); a flaky test (#54).
- **Merged 2026-12-04:** MCP `youRanIt` flag and unused import (#52, PR #59); per-plugin limits `cpuMs` 5000 and `subRequests` 500 per call (#15, PR #60; local workerd enforces neither, so #15 stays open until the `docs/deploy.md` section 6 probe passes on the deployed Worker); hosts and removed scopes hidden from non-Owners over MCP (#61, PR #63); partner 4xx/5xx is a failed send and the person who ran it is notified (#52, PR #64); `@types/node` 22.20.7 (#62, PR #65); test files run 3 at a time sized by free memory (#67, PR #69); `npm run test:affected` for the worker loop (#68, PR #70); review cleanups (#71, PR #72); line-ending-independent tests (#90, PR #91). Public pages (design `docs/public.md`, PR #66): deploy config outside the repo (#73, PR #85), contract 0.2 (#74, PR #88), kernel page sanitizer (#75, PR #87), forms on the consent screens (#84, PR #89), vars allowlist in the committed config (#86, PR #92).
- **Merged 2026-12-04 (public pages, continued):** shell sign-off card, preview frame and Pages view (#93, PR #96); the PublicSite entrypoint and public router (#77, PR #95); site forwarding snippet and setup guide (#79, PR #98); form endpoint (#78, PR #99).
- **Merged 2026-12-09:** indexed image lookup (#97, PR #103); Approve kept for pages with hidden characters (#100, PR #102); deploy-wide daily form cap (#101, PR #106); docs and Edge spike results (#104, PR #105); pages plugin (#80, PR #107); pages follow-ups (#111, PR #115); a refused plugin action shown as a failure (#108, PR #116); doc-only changes gated by `test:affected` and a `TEST_CONCURRENCY`-proof test (#113, #114, PR #117); only an Owner or Marketer can take a page down through a plugin, and the pages plugin installs with sign-off (#109, #110, PR #118); take-down follow-ups (#119, PR #121); faster slowest tests (#112, PR #120).
- **Merged 2026-12-11:** installer keeps the site's domains in `routes`, build check, complete custom-entry snippet (#151, #152, #150, PR #170); release v0.2.2 (PR #172); contract 0.3 begins with per-action roles and Marketers approving sends (#22, #165, PR #171); a credential's header and scheme (#14, PR #173); read scopes on emitted events (#12, PR #176); refused credential header list hardened (#174, PR #178); consent per purpose and channel, double opt-in and message purpose (#157, #161, PR #175); plugin uninstall with sign-off, kept data and reinstall choice (#166, PR #179); Cloudflare Email Service as the kernel's email channel (#156, PR #180); sending limits and a pending cap per plugin (#164, PR #181); unsubscribe link, suppression list and signed provider events (#162, PR #182); form event needs a contact read scope, scopes rechecked at delivery (#177, PR #184); contact deletion on request (#163, PR #185). Phone numbers in E.164 on every kernel write and lookup (#183, PR #187). Design docs: `docs/kernel.md` sections 11 and 17 to 20, `docs/contract.md` ("What 0.3 adds").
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

Changed from the original four-file design on 2026-12-02 (owner: "Yes, merge", PR #11): `schema.sql` became numbered migrations because plugin data survives a code update; the manifest declares actions (so the AI can call them over MCP), allowed web hosts and workflow steps; approvers must be workspace users in v0.1.

- Git sync: connect a private repo once; the platform commits the bundle on every AI change, and a push to main updates the live plugin.
- Marketplace: publish strips private data and opens a PR to a public registry; installs go through a permission consent screen.
- "Fork with AI": install a community plugin, then ask the AI to adapt it.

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

## 7. Decisions

Dated, with the owner's words where they were given.

- **2026-12-02 License: AGPL-3.0.** Owner chose "AGPL-3.0".
- **2026-12-02 Stack: Astro + TypeScript, no Vite tooling.** Owner: "The stack should be Astro+typescript. No vite !" Astro builds the shell to static assets; a hand-written Worker serves the API and the assets. No Vite plugin, no Vitest: tests are plain Node scripts (`node --test`) that drive the Worker through Wrangler's local runtime.
- **2026-12-02 AI: MCP first.** Owner: "MCP first, later an in app chat working on top of the same MCP server". The platform holds no LLM key in v0.1. It exposes an MCP server; the owner's own AI client writes plugins and runs orchestration through its tools. The platform validates, previews and holds every install for sign-off. A later in-app chat uses the same MCP tools.
- **2026-12-02 Cloudflare: Workers Paid is available; deploys are allowed.**
- **2026-12-02 Public repo `morshedgit/opensignoff`.** Owner: "No name beyond morshedgit github account. No keys, no tokens. no .env file." Nothing private is committed: no personal or company names, no secrets, no `.env` or `.dev.vars`.

- **2026-12-02 Tooling from the spike (PR #9).** Owner: "yes to all three". Accepted: `@cloudflare/worker-bundler` (experimental, pinned) as the plugin compile path; npm `allowScripts` approves only the `workerd` postinstall; Node >=22.18 with untypechecked `node --test` scripts.

- **2026-12-02 Plugin contract v0 merged (PR #11).** Owner: "Yes, merge". Section 3 updated to match.
- **2026-12-02 Plugin event data.** Owner: "Later is fine". Plugin-emitted events may carry contact data to subscribers without a CRM read scope in v0.1; the consent text says so. Enforcement is issue #12 (contract 0.3 since 2026-12-04).

- **2026-12-02 Loader rules (PR #13).** Owner chose all four recommendations: migrations are all or nothing per install or upgrade ("All together"); credentials are sent as `Authorization: Bearer` in v0.1, with a per-credential header in a later contract, issue #14 (0.3 since 2026-12-04) ("Bearer now, configurable in 0.2"); every upgrade waits for sign-off, even with no new consent ("Yes, always sign off"); plugins cannot see the kernel's install and upgrade tickets ("Hide them").

- **2026-12-02 Plugin actions by role.** Owner: "leave it". In v0.1 any workspace user, Staff included, may run any plugin action; sends, publishes and spends still wait for an approver. Per-action roles in the manifest are issue #22 (contract 0.3 since 2026-12-04). Also 2026-12-02: the salon-walkin refill reminder counts from the visit and plugin workflows never pause for approvals (owner: "Count from the visit"); people upload assets and plugins refer to them by id (owner: "People upload, plugins refer").

- **2026-12-03 First deploy split.** Owner chose "Split (recommended): owner does login + 2 secrets in own terminal; manager runs d1 create, predeploy check, deploy". The SETUP_TOKEN is never generated or printed in an agent session.
- **2026-12-03 Login limits and disable (PR #34, issue #21).** Owner: "Keep 5 / 30 per 15 min" (5 failed sign-ins per email and 30 per IP in a 15-minute window). An Enable action to undo a disable comes later (owner: "Later, as a follow-up issue"), issue #36.

- **2026-12-04 Answers on the dashboard (owner pressed "approved" or picked the option).**
  - MCP hides a plugin's hosts and an upgrade's removed scopes from non-Owners (a8, "approved"; issue #61, PR #63).
  - `@types/node@^22` becomes a dev dependency (a9, "approved"; issue #62).
  - Keep the 1000/min chainless CRM write budget (a10, "approved") and the 5-minute plugin call limit (a11, "approved").
  - A partner's 4xx or 5xx answer to an approved send counts as a failed send (a12, "approved"); the failure notice also goes to the person who ran the action (a13, "approved"). Both are issue #52 item 4.
  - Per-plugin limits stay at 5000 ms CPU and 500 subrequests per call (a14, "Yes, keep 5000 ms / 500"); install the limits probe on the deployed workspace (it can now be uninstalled with sign-off, #166, PR #179) (a15, "Yes, install it after deploy").

- **2026-12-04 Public pages and forms design (issue #44).** Owner: "1.a 2. plugin written 3. honeypot 4. one per business 5. no signoff". Service Binding from the business site Worker; plugin-written page HTML served by the kernel in a strict sandbox; honeypot and timing spam check (no Turnstile for now); one opensignoff Worker per business; a form submission creates the contact without a sign-off (sends still wait).

- **2026-12-04 More dashboard answers.** Redeploy: "Retry now" (a16). Design follow-ups on #44: page paths "Any path on site 404 (recommended)" (a17); "Yes (recommended)" to ship pages and forms alone as contract 0.2 and move #12, #14, #22 to 0.3 (a18); "Yes (recommended)" to never fill email or phone on a matched contact (a19); "One plugin stylesheet (recommended)" (a20). Speed audit (/speedup): build both speed issues first (owner: "priortize the speed up issues first"). Who may approve a publish: "Owner may approve alone (today's rule)" (a21). Start building public pages before the demos: "Yes, start with #73 and #75; I will do the browser spike." (a22).
- **2026-12-09 Hidden characters on a page (a23, issue #100).** Owner: "Keep Approve, show markers and a warning (recommended)." A page publish card with right-to-left or hidden format characters keeps Approve; the markers and the notice are the warning. Other payload kinds keep Approve withdrawn.
- **2026-12-09 Deploy-wide daily cap on public forms (a24, issue #101).** Owner: "Add a deploy-wide daily cap (e.g. 5,000) with an Owner notice." At most 5,000 accepted public form posts per UTC day across the whole deploy (a kernel constant, counted all or nothing with the per-form counters); past it posts get the same refusal as a per-form cap, and the Owners get one notice per UTC day. Turnstile stays later.
- **2026-12-09 Plugin take-downs need an Owner or a Marketer (a109, issue #109).** Owner: "Yes (recommended)." The kernel's `PAGES.unpublish` stub refuses when the person who ran the action is Staff, or when no person ran it (an event handler, a workflow step), with `{ ok: false, problems }` (`role.not-allowed`), and the page stays live; Owner and Marketer are allowed, and the log entry names who ran the action. This narrows the 2026-12-02 "leave it" rule (any workspace user may run any plugin action) for this one stub only; per-action roles stay issue #22.
- **2026-12-09 The pages plugin is installed like any other (a110, issue #110).** Owner: "Normal install with sign-off; fix the doc (recommended)." No default install: an Owner installs `plugins/pages` through the install sign-off; `docs/public.md` section 9a no longer says it comes by default.
- **2026-12-09 Speed audit (issues #112, #113, #114).** Owner: "build all three": the slowest tests (#112); a change that touches only `.md` files is gated by `npm run test:affected`, not the full `npm test` (#113); `scripts/run-tests.unit.test.ts` no longer depends on the caller's `TEST_CONCURRENCY` (#114).
- **2026-12-10 Embedded install mode (issue #125, design `docs/embed.md`).** Owner accepted all twelve recommendations ("Accept" on Q1 to Q12): embedded mode (`npx opensignoff add` into an Astro site on Cloudflare, one Worker) is a second install mode and standalone stays the default; Vite is allowed only in `fixtures/embed-site/`, outside `npm test`, run by `npm run test:embed`; the site's hosts are committed in the site's own `wrangler.jsonc`; `run_worker_first: true` and its cost are accepted; embedded mode is for site code the owner trusts and `add` warns; the package ships built JavaScript and type declarations; the owner reserves `opensignoff` on npm before E5; Wrangler config files only (Vite plugin v1); our classes follow the site's `exports` or `migrations` form; an `OS_` prefix on names inside the Worker; the admin subdomain is required (`app.` suggested, no workers.dev); plugins as folders in the site repo come later.
- **2026-12-10 Embedded mode travels through GitHub, not npm (issue #125).** Owner: "I like the idea `npx github:morshedgit/opensignoff add`" and "it can do all the necessary steps. even as for some input for user like the subdomain", then "go". A release is a tag on a `release` branch holding the built package; `add` copies it into the site's repo as `opensignoff/` (a `file:` dependency), asks for the hosts and instance name (each also a flag), shows every change before writing, creates the database and sets the secrets in the person's own terminal (skipped for agents), and never deploys. Reserving the npm name (Q7) is not needed now.
- **2026-12-10 One name: every account-wide name comes from the admin address (issue #147).** Owner: "the instance name and app name and subdomain all should be one thing! it does not make sense to have different names for them", "it is not possible to serve two apps on the same subdomain", and "you have to make sure all resources on the account come from subdomain and domain name. it should resolve conflicts and on the user side, I just provide the subdomain." Embedded `add` asks only for the subdomain (`--subdomain`); the domain comes from the site's routes or Astro `site` (asked, or `--domain`, when there are several or none; never guessed); the public origin defaults to the domain (`--public-origin` overrides). The instance is derived from the full admin host (`app.example.com` -> `app-example-com`), and the database, Workflows and rate-limit ids derive from it; `--instance` and `--app-host` are refused. Before writing, `add` checks the account with the person's Wrangler login and, when the names exist (an earlier install or a leftover), offers reuse in a terminal or stops with the delete commands; never a suffix. `sync` keeps the recorded name and warns when the address changed. Multi-app per site is postponed (owner, 2026-12-10). Standalone mode (`deploy.local.json` `instance`) is unchanged.
- **2026-12-11 Installer outage (issues #151, #152).** The first real embedded install wrote a `routes` list with only the admin host; the deploy removed the site's dashboard-set apex domain and the public site was unreachable for about 20 minutes until a fix PR in the site's repo added it back. Owner: "this was a critical bug, we should not bring down the site!" Both issues are labelled `critical`; owner: "Open the issues, but lets work on them later". Changes to a live site go through a PR, not a push to main (owner: "why do we push to main, why not opening a PR?").
- **2026-12-11 Design review and the marketing primitives (issue #153).** A read-only review of the design and of #153 to #160 recommended fixing the installer outage first (#151, #152), finishing the v0.1 proof, a stricter rule for a primitive, and splitting contract 0.3. Owner: "I agree with the recommendation in general", then answered the twelve questions one by one:
  - **Rule for a primitive:** the kernel gets the smallest hook that lets it enforce a rule a plugin could otherwise break, or show and then perform exactly what was approved; storage, editors and UI stay in plugins.
  - **Q1, first email channel** ("yes"): Cloudflare Email Service is a kernel adapter behind `OutboundChannel`, a recorded exception to "everything else is a plugin" (#156).
  - **Q2, providers** ("Yes"): providers start as declarative descriptions in the manifest that the kernel carries out; no AI-written provider code; code providers later, written or reviewed by a person (#155).
  - **Q3, message purpose** ("yes"): every message is marketing unless its plugin declared a transactional class that the Owner approved at install (#161).
  - **Q4, implied consent** ("yes"): plugins may record implied consent with an expiry date, labelled with the plugin; express consent and withdrawal are kernel-only and withdrawal wins; expiry periods are Owner settings, and the owner confirms the legal reading (#157). Widened by the 2026-12-11 working decision on issue #214 below: an MCP client acting for an Owner or a Marketer may also record express consent; plugins still cannot.
  - **Q5, double opt-in** ("your recommendation"): on by default for public email sign-ups, a switch per form, the confirmation wording approved once per form (#157).
  - **Q6, automations** ("the approval should be for the automation not individual actions right?", then "yes"): an automation is approved as a whole (trigger, steps, exact texts, a daily cap, an end date); its sends then run without a ticket each, still checked for consent; any change needs a new approval; undeclared, over-cap and per-person-written sends still get their own ticket (#167). This refines "nothing goes live without a human sign-off" to one sign-off per exact automated message text.
  - **Q7, approvers** ("b, your recommendation", then "yes"): Owners and Marketers may approve sends, campaigns and automations; who may approve depends on role only, so the person who asked for a sign-off may approve it (2026-12-11, owner: "Ditch the bloody thing!", #213); installs, upgrades and spending stay Owner-only (#165).
  - **Q8, limits** ("yes, your recommendation"): Owner settings, defaults 2,000 recipients per campaign, 1,000 messages per day, 50 waiting send requests per plugin (#164).
  - **Q9, tracking** ("make the pixel optional"): an open-tracking pixel as a switch per campaign, off by default and shown on the card; no click tracking, UTM tags instead (#159).
  - **Q10, deletion** ("yes"): an Owner deletes a contact on request in 0.3; plugins are told and must confirm; a one-way fingerprint stays on a do-not-contact list (#163).
  - **Q11, sidebar** ("b, your recommendation"): fixed kernel sections plus groups that appear only when a plugin fills them (#154).
  - **Q12, versions** ("split, your recommendation, keep sidebar in 0.4"): contract 0.3 is safe real sending (#22, #14, #12, #157, #161 to #166, #156); contract 0.4 is the marketing suite (#168, #158, #159, #160, #167, #155, #154). GitHub milestones "contract 0.3" and "contract 0.4" hold them; #83 was replaced by #157 and #162.

- **2026-12-11 Later owner answers (contract 0.3 and 0.4 follow-ups).**
  - **Do-not-contact removal (#189):** "Yes, Owner only, logged." Only an Owner may remove an address from the do-not-contact list; the kernel checks the address by its fingerprint, deletes the entry and records who and when, never the address. It gives no consent.
  - **Automation consent wording (#167, PR #193):** the owner approved (owner, in chat: "approve the consent wording") the text for `notify.contact`: "Prepare emails or text messages to your contacts. Nothing is sent until an Owner or a Marketer approves it: either the message itself, or an automation that covers that exact text. In an approved automation, only the contact's name and the business's name and address are filled in for each person."
  - **Marketing SMS opt-out line (#199):** "Yes, build it." A marketing text message ends with the kernel's line (`<business name>: Reply STOP to opt out.`), shown on the card, and goes out only through a provider that can report STOP replies.

- **2026-12-11 Contract 0.3 working decisions (working assumptions made by workers, not owner decisions; the owner has not reviewed them).**
  - The `send_email` binding is added only with `add --email` or `sync --email` and is commented out in `wrangler.jsonc`, because Cloudflare requires Email Routing and a verified address first (#156).
  - Suppression entries keep a plain address plus a keyed hash, and only an Owner removes an entry (#162).
  - A complaint or an SMS STOP blocks marketing only; a hard bounce blocks all messages (#162).
  - Unsubscribe tokens never expire; changing `VAULT_KEY` breaks unsubscribe links and the suppression list lookups (#162).
  - A send deferred past the daily limit goes at most once; only `notify.contact` counts toward the daily limit (#164).
  - A deleted contact's deals are deleted, not kept anonymised (#163).
  - A confirmation link used after a withdrawal counts as opting back in (#157).

- **2026-12-11 Contract 0.4 working decisions (worker assumptions, not reviewed by the owner).**
  - An automation's covered send goes only to the contact who triggered it (the contact the event names; otherwise one contact per run step and message). Anything else gets its own ticket (#167).
  - An automation's text may fill only the four kernel blanks (`contact.name`, `contact.firstName`, `business.name`, `business.address`), never plugin values or contact fields (#167).
  - There is no fallback provider: one chosen provider carries each channel, and a missing or refused one fails the send (#155).
  - Plugins get a bare segment count and never members; a plugin's rule cannot hold a consent clause, so a count cannot reveal one contact's consent (#158).
  - Campaigns are made only by an Owner or a Marketer, not by plugins, for the same reason (#160).
  - A Marketer cannot approve a campaign where they recorded a recipient's consent; an Owner can (#160). The rule that a Marketer cannot approve a campaign they made ended with #213.
  - The recipient list is frozen when the campaign ticket is made and can only shrink; a stale send claim is marked "may have been sent" and never resent (#160).
  - Marketing SMS needs a business name and a STOP-capable provider with its callback secret connected, or it is refused before any ticket (#199).
  - Contact field values that no longer fit a plugin's declaration are kept but not read, so a rollback brings them back (#168).
  - A segment's consent evaluation reads at most 10,000 contacts; a rule over a cap is refused, never truncated (#158).

- **2026-12-11 An MCP client may record express consent (issue #214; the manager's working decision, which the owner has not confirmed yet).** The owner described the flow "ask it to add my email as a contact and send me an email like for a campaign", so an MCP client acting for an Owner or a Marketer may record that a contact agreed to marketing messages, under that user's name and marked as recorded through an MCP client. `save_contact` never lifts a stop on the contact it matches, nor a suppression or do-not-contact entry for that contact's address, and it never changes the stored email or phone of a contact who asked to stop on that channel. A stop is kept with the contact, not the address: once a plugin action has changed such a contact's address, the old address can be saved as a new contact and "agreed" recorded for it, with the same token; and one number written two ways can be two contacts, either way round, so that a stop on one does not hold for the other (for example, while no default country is set, its national form and the number in full; with one set, the number typed with its country code but without "+" and the same number typed with "+") (not closed, issue #220; `docs/kernel.md` section 17). Plugins still cannot record express consent.
- **2026-12-12 An approved automation does not send on consent recorded through an MCP client alone (issue #214; the manager's working decision, not yet reviewed by the owner).** A marketing message an approved automation would cover gets its own ticket when the contact's consent for the channel is valid only because of a record made through an MCP client, and the ticket's reason says the consent was recorded through an MCP client. Consent recorded in the app or through a form, and implied consent from a plugin, stay covered as before.
- **2026-12-12 Consent stays with the contact when its address is changed (issue #218; the manager's working decision, not yet reviewed by the owner).** What a contact said about marketing, agreed or asked to stop, stays with the contact when its email or phone is changed, for every role; the timeline entry of the change names the old and the new address and is the record of it. Showing a changed address on the consent card is issue #220.
- **2026-12-12 An Owner may change the address of a contact who asked to stop (issue #218; the manager's working decision, not yet reviewed by the owner).** In the app an Owner may change the email or phone of a contact who asked to stop on that channel, and the stop stays; a Marketer and Staff are refused and told that an Owner can; over MCP it stays refused for every token.
- **2026-12-12 "Add a contact" in the app never changes a contact that is already there (issue #218; the manager's working decision, not yet reviewed by the owner).** When the typed email or phone finds a contact, nothing is added or changed and the answer names that contact with a link to its page; a contact is changed only on its own page. `save_contact` over MCP still adds or changes, and says what it replaced.
- **2026-12-12 "Agreed" needs a number in full international form in the app too (issue #218; a working decision, not yet reviewed by the owner).** For a phone number the kernel cannot put in full international form, as written or as completed with the default country, "agreed" is refused in the app for every role, with the MCP tool's sentences; a stop and a plugin's implied consent need no address.

### Still open

- **Trusted tier for first-party plugins** (risk 4).
- **Self-host versus hosted** for channels behind platform review (risk 5).
- npm scope and domain for the name are not yet confirmed as registered.

## 8. Working conventions for this repo

- TypeScript, Astro (shell), Cloudflare Workers, Hono, D1, Workflows, Dynamic Workers. Wrangler for local dev and deploy. No Vite plugin, no Vitest.
- **Public repo.** Never commit names other than `morshedgit`, secrets, tokens, `.env` or `.dev.vars`. Commits are authored as `morshedgit <morshedgit@users.noreply.github.com>`.
- **Keep the kernel slim.** If something can be a plugin, it is a plugin. Push back on adding features to the core.
- The plugin contract is the product's main API. Change it deliberately and version it.
- Look up current Cloudflare docs before using Dynamic Workers, Facets, Workflows or Agents SDK APIs; several are beta and signatures move.
- Write tests for the plugin loader, permission enforcement and the approval paths before adding modules.
- `npm test` runs test files up to 3 at a time through `scripts/run-tests.ts` (issue #67); it picks fewer when free memory is short, and `TEST_CONCURRENCY=1` forces one at a time. A test file that starts a runtime must use `startKernel` (random port, no persisted state), so files never share one.
- Workers use `npm run test:affected` while working (issue #68): `scripts/affected-tests.ts` picks the test files that changed, import a changed file (directly or through other files) or name its path in a string, plus an always-run list; a change under `worker/`, `plugins/` or `scripts/probes/` picks every test that uses the harness or the kits (they reach the Worker and plugins by name, not by import), and `src/` or `scripts/build-shell.ts` adds `shell.test.ts`; prints each with the reason, and hands them to `scripts/run-tests.ts`. It runs every test when unsure (package.json, the lockfile, a tsconfig, wrangler.jsonc, the harness and kits, `contract/`, a deleted or renamed file, an unknown file type). It skips the shell build and `tsc`. The full `npm test` still runs once before the PR and gates the merge. A change that touches only `.md` files is the exception: `npm run test:affected` on the committed tree gates it, and the PR says so.
- Do not narrow or reorder the vision in section 1 without asking the owner.

## 9. Naming and positioning

- Repo: `opensignoff`
- GitHub description: "Open-source, AI-first alternative to GoHighLevel for small businesses. A slim kernel that extends itself with AI-generated plugins, and nothing goes live without your sign-off. Built on Cloudflare."
- Suggested topics: `crm`, `marketing-automation`, `ai-agents`, `cloudflare-workers`, `plugin-system`, `human-in-the-loop`
- Add "(early development)" to the description until the v0.1 demos work.
