# Site hooks

Your website's own forms keep doing what they do (a thank-you, a download, a longer process) and also send opensignoff what it needs. Each hook is one place your site sends to, such as a contact form or a download request, called at `/_os/h/site-hooks/<address>` on your public host (for example `https://go.example.com/_os/h/site-hooks/contact-form`). On each call a live hook saves the person as a contact with the hook's tags, records their consent to marketing email only when they typed their email address and ticked the box, keeps the rest of what they sent on the contact's timeline, and emits `site-hooks.received`. A call never changes a contact's stored email or name, and a phone that already belongs to another contact is not added. A call from your site's own code in the same deploy (no key) or from a server with a key gets a receipt (`receiptId`, `contactId`, and `consent`: `recorded`, `not-given` or `not-recorded`), and `GET /_os/h/site-hooks/receipts/<id>` with the key gives its status. A call from a visitor's browser without a key gets only `{ "ok": true }` or an error code, the same whether or not the person was already known. An AI client sets hooks up; each hook's screen says in plain words what it does, with its last 7 days, and folds the technical details.

## The full address and a site Worker's binding (1.4)
Each hook's screen shows its full address on your public host and an example call from there. A site that runs its own Worker in the same Cloudflare account can call a hook through a service binding to opensignoff's `Hooks` entrypoint instead, without a key; the screen shows that snippet too. Needs opensignoff v0.22 or later (`ctx.publicUrl`).

## Who can call a hook (1.2)
Three kinds of caller:
- **Your site itself.** When opensignoff is installed inside your site (one deploy), your site's own server code calls the hook directly, with no key. The call never leaves your site, so a key would protect nothing. It gets the same answer as a call with a key, receipt included.
- **Another server, with a key.** A separate backend, a booking tool or a payment tool sends a key an Owner made under Plugins, Site hooks, Calls from outside.
- **Visitors' browsers, without a key.** Only for a hook that says so, and only from the websites an Owner listed. The answer is `{ ok }` or an error code, never a receipt. Each call must also pass opensignoff's bot check (below).

Every other check applies to all three: the hook's own checks, consent only when the box was ticked, the limits, the size, the log, and no email to a stored address for a call that gave a phone only. The plugin needs no extra permission for the first kind: the kernel decides which path a call took.

## The bot check for browsers (1.3)
Anyone can send to an address on the web, so a call from a browser without a key gets the same check as opensignoff's own forms before the hook runs. Your site's form must carry two things:
- **A one-time pass from opensignoff.** The page gets it when it is shown, and the form sends it back. It works once, only for that hook, and only from 3 seconds to 2 hours after the page got it, so a script that sends at once, sends the same pass again, or makes one up is turned away.
- **A hidden field left empty.** People never see it, so they leave it empty; bots that fill in every field give themselves away.

A call that fails the check never reaches the hook: nobody is saved and nothing is sent. Calls from your site's own server code and calls with a key need neither.

<details>
<summary>For a site developer: the token and the honeypot</summary>

The token goes in the field `_os_t`, the honeypot is the field `_os_hp`; the kernel checks both and takes them out, so the hook never sees them. A refusal is `{ "error": "token.missing" }` (or `token.invalid`, `token.expired`, `token.too_fast`, `token.honeypot`; all 400) or `token.used` (409). Each token is spent by the call that uses it, also when that call is then refused for its limits, so get a new one before sending again.

A page your site's own server code renders (embedded mode, docs/embed.md section 5.4):

```ts
import { env } from "cloudflare:workers";
import { inboundFormToken } from "opensignoff/worker";

const token = await inboundFormToken(env, "site-hooks", "/contact-form");
```

```html
<form id="contact">
  <input type="hidden" name="_os_t" value="{token}">
  <input name="_os_hp" style="display:none" tabindex="-1" autocomplete="off">
  <input name="email" type="email" required>
  <button>Send</button>
</form>
```

A static page gets a token from opensignoff when the visitor first clicks or tabs into the form (not on every page load, so visitors who never use the form cost nothing), on one of the websites an Owner listed for Site hooks under Calls from outside:

```js
let token; // a promise, fetched once, on the form's first focus
form.addEventListener("focusin", () => {
  token = fetch("https://example.com/_os/h/_token/site-hooks/contact-form").then((r) => r.json()).then((j) => j.token);
}, { once: true });
// When the visitor sends the form:
const body = new FormData(form);
body.set("_os_t", await token);
const answer = await (await fetch("https://example.com/_os/h/site-hooks/contact-form", { method: "POST", body })).json();
```

The token address answers only those websites (`Origin`, or for a page on the same website the `Referer`'s origin), 30 tokens a minute per visitor and 5,000 a day.
</details>

<details>
<summary>For a site developer: calling a hook from your site's own code</summary>

`callInbound` from `opensignoff/worker` (embedded mode, docs/embed.md section 5.4) runs the hook in-process, with the Worker's own `env`:

```ts
import { env } from "cloudflare:workers";
import { callInbound } from "opensignoff/worker";

const r = await callInbound(env, "site-hooks", "/contact-form", { email: "person@example.com", name: "Sam Example", consent: true }, { idempotencyKey: "post-1", request }); // request: the visitor's request your code is answering
// r.status 200, r.body { ok: true, receiptId, contactId, consent }
const s = await callInbound(env, "site-hooks", `/receipts/${r.body.receiptId}`, undefined, { method: "GET" });
```

The hook sees it as a key call (`auth: { kind: "key", label: "same-deploy" }`); the plugin log marks it `via: "same-deploy"`. It counts against its own limits (300 a minute and 20,000 a day), not a key's. Pass the visitor's request as `request` (`{ idempotencyKey, request }`): each visitor is then held to 10 a minute, so one visitor sending in a loop cannot use up the limit for everyone, and the hook gets `client`. Nothing a request sends (a header, Origin, Host, a cookie) can make an outside call take this path: an outside call without a key or an allowed website is refused.
</details>

## Answering the visitor (1.1)
A hook can answer the call at once, for your site to show or follow: a message (`message`), a page to send the visitor to (`redirect`: a path such as `/thanks`, or a full https address on one of the hook's websites), and a file to download (`download`: `{ url, expiresAt, name }`). The answer is `{ ok, message?, redirect?, download?, downloadError? }`, plus the receipt for a call with a key; `downloadError` (`download_not_approved`) comes instead of `download` only when the approval ended during the call itself. Show `message` as text (for example with `textContent`), never as HTML. A file is handed out only after an Owner or a Marketer approves the hook (the hook's Ask for approval button); the approval card shows the file. Each call then gets its own download link, made and signed by opensignoff on your business site, which works for 15 minutes and gives exactly the approved version of the file; the file itself never becomes public. Until the hook is approved, and again after any change to it, a call is refused with `download_not_approved` (409) and nothing is saved, and links already given out stop working.

## Starting automations
- **Each time a hook is sent, through the Automations plugin.** An automation whose trigger is a website hook (`site-hooks.received`, filtered by the hook's trigger name) starts on every submission, under the automation's own rules for running again. A call with a phone number only starts it too, and the kernel sends no email because of it (the event says `emailTyped: false`); the automation's other steps still run.
- **Through the hook's tags, as an alternative.** An approved automation whose trigger is a tag being added (`crm.contact.tagged`) starts when a hook adds that tag. It fires only when the tag is new to the person: someone who already has the tag does not start it again. Tags are added only when the person typed an email address: a call with a phone number only (or matched by phone) adds no tags, so no tag starts an automation, and changes nothing on a contact it matches by phone, not even an empty name; it still saves a new contact by phone, puts the answers on the timeline and emits `site-hooks.received` with `emailTyped: false`.
- **In any other plugin.** A plugin that listens for `site-hooks.received` gets the contact, the trigger name (`trigger`), the hook's name (`hook`) and `emailTyped`. `emailTyped` is false when the person gave only a phone number, and the kernel then sends no email because of the event.

## Permissions
- `store.write`: keeps the hooks themselves (a `hook` kind under Marketing): address, field mapping, consent wording, tags and the trigger name.
- `gate.share`: asks for approval of a hook that gives a file, and once it is approved, gives each visitor a 15-minute download link to the approved version of that file.
- `inbound.receive`: answers your website's calls at `/_os/h/site-hooks/...`, and calls from your site's own code in the same deploy. An Owner makes the keys, and turns on calls without a key for the websites they list, under Plugins, Site hooks, Calls from outside.
- `crm.consent.write`: records the consent a person gave by ticking the box, with the hook's exact wording and its name as the source. It works only while answering a call, and it includes finding, saving and updating contacts with their tags.
- `crm.timeline.write`: keeps what the person sent, besides their email, name, phone and consent box, on their timeline.
- `events.emit`: emits `site-hooks.received` with the contact, the hook's name, its trigger name and `emailTyped`, for plugins that listen for it.
- `events.subscribe`: hears `crm.contact.deleted`, so a contact deleted on request is taken off the hook's call records.

## What it sends or publishes
No email or page. It saves contacts, consent and timeline entries, adds tags and emits an event. A hook that gives a file hands out short-lived download links to it, only after its own sign-off. An automation that emails people when a hook adds a tag or emits its event sends only after its own sign-off.
