# Site hooks

Your website's own forms keep doing what they do (a thank-you, a download, a longer process) and also send opensignoff what it needs. Each hook is one place your site sends to, such as a contact form or a download request, called at `/_os/h/site-hooks/<address>` on your public host (for example `https://go.example.com/_os/h/site-hooks/contact-form`). On each call a live hook saves the person as a contact with the hook's tags, records their consent to marketing email only when they typed their email address and ticked the box, keeps the rest of what they sent on the contact's timeline, and emits `site-hooks.received`. A call never changes a contact's stored email or name, and a phone that already belongs to another contact is not added. A call from your site's own Worker through the `Hooks` binding (no key) or from a server with a key gets a receipt (`receiptId`, `contactId`, and `consent`: `recorded`, `not-given` or `not-recorded`), and `GET /_os/h/site-hooks/receipts/<id>` with the key gives its status. A call from a visitor's browser without a key gets only `{ "ok": true }` or an error code, the same whether or not the person was already known. An AI client sets hooks up; each hook's screen says in plain words what it does, with its last 7 days, and folds the technical details.

## Where it shows (1.8)
Hooks are under Website, Connected forms: the calls of the last week show above the list (also on Home), each hook opens on its address and how to call it, and an empty list shows how to start. The plugin's own screen (Plugins, Installed, Site hooks) has no pages: there is nothing to set up there.

## The full address and a site Worker's binding (1.4)
Each hook's screen shows its full address on your public host and an example call from there. A site that runs its own Worker in the same Cloudflare account can call a hook through a service binding to opensignoff's `Hooks` entrypoint instead, without a key; the screen shows that snippet too. Needs opensignoff v0.22 or later (`ctx.publicUrl`).

## Who can call a hook (1.2, 1.5)
Three kinds of caller:
- **Your site's own Worker.** A site Worker in the same Cloudflare account calls through a service binding to opensignoff's `Hooks` entrypoint, with no key: only a Worker in the account can declare the binding. It gets the same answer as a call with a key, receipt included.
- **Another server, with a key.** A separate backend, a booking tool or a payment tool sends a key an Owner made under Plugins, Connected forms, Calls from outside.
- **Visitors' browsers, without a key.** Only for a hook that says so, and only from the websites an Owner listed. The answer is `{ ok }` or an error code, never a receipt. Each call must also pass opensignoff's bot check (below).

Every other check applies to all three: the hook's own checks, consent only when the box was ticked, the limits, the size, the log, and no email to a stored address for a call that gave a phone only. The plugin needs no extra permission for the first kind: the kernel decides which path a call took.

## The bot check for browsers (1.3)
Anyone can send to an address on the web, so a call from a browser without a key gets the same check as opensignoff's own forms before the hook runs. Your site's form must carry two things:
- **A one-time pass from opensignoff.** The page gets it when it is shown, and the form sends it back. It works once, only for that hook, and only from 3 seconds to 2 hours after the page got it, so a script that sends at once, sends the same pass again, or makes one up is turned away.
- **A hidden field left empty.** People never see it, so they leave it empty; bots that fill in every field give themselves away.

A call that fails the check never reaches the hook: nobody is saved and nothing is sent. Calls through the binding and calls with a key need neither.

<details>
<summary>For a site developer: the token and the honeypot</summary>

The token goes in the field `_os_t`, the honeypot is the field `_os_hp`; the kernel checks both and takes them out, so the hook never sees them. A refusal is `{ "error": "token.missing" }` (or `token.invalid`, `token.expired`, `token.too_fast`, `token.honeypot`; all 400) or `token.used` (409). Each token is spent by the call that uses it, also when that call is then refused for its limits, so get a new one before sending again.

A page gets a token from opensignoff when the visitor first clicks or tabs into the form (not on every page load, so visitors who never use the form cost nothing), on one of the websites an Owner listed for Site hooks under Calls from outside:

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

## Answering the visitor (1.1)
A hook can answer the call at once, for your site to show or follow: a message (`message`), a page to send the visitor to (`redirect`: a path such as `/thanks`, or a full https address on one of the hook's websites), and a file to download (`download`: `{ url, expiresAt, name }`). The answer is `{ ok, message?, redirect?, download?, downloadError? }`, plus the receipt for a call with a key; `downloadError` (`download_not_approved`) comes instead of `download` only when the approval ended during the call itself. Show `message` as text (for example with `textContent`), never as HTML. A file is handed out only after an Owner or a Marketer approves the hook (the hook's Ask for approval button); the approval card shows the file. Each call then gets its own download link, made and signed by opensignoff on your business site, which works for 15 minutes, or as long as the hook's How long each download link works says (15 minutes to 43,200, which is 30 days), and gives exactly the approved version of the file; the file itself never becomes public. The lifetime is part of the approval: the card says it, and a change to it needs a new approval. Until the hook is approved, and again after any change to it, a call is refused with `download_not_approved` (409) and nothing is saved, and links already given out stop working.

## Values passed on with the event (1.6)
A hook can pass values your site sends for the person on with its event, for an email sent because of it: a personal link, a code and details. Say the name your site sends each under (Passed on with the event: Personal link comes in as `download_url`, for example). They go in the event's `data` as `link`, `code` and `details`, and a triggered email of the Transactional email plugin can use them as `{{event.link}}`, `{{event.code}}` and `{{event.details}}`. So a site that prepares a link for someone, even days after they signed up, calls the hook with their email and the link, and the approved triggered email sends that person their own link.

- A link must be a web address starting with `https://` (or `http://`), with no spaces, at most 2,000 characters; otherwise the call is refused with `invalid_link` (400) and nothing is saved. A code or details is text of at most 1,000 characters with no hidden characters (`invalid_code`, `invalid_details`). A value the call leaves out is not passed on; an email that needs it is held for that person.
- A hook that gives a file (1.9) makes the visitor's download link before it emits its event and passes it on itself: the link as `link` and, as `details`, the hook's Title of the download, for emails (such as Price Guide 2027), or the file's name when that is empty. So an automation started by the hook can email the person `{{event.link}}` and `{{event.details}}`, also in the subject, since the hook makes both values itself (the plugin declares them as its own, `ownValues`). Set the link's lifetime long enough for an email someone opens later, such as 10080 minutes (7 days). Because those two names are the hook's own, a hook with a file that also names a Personal link or Details to pass on is not ready to take calls; pass a code, or keep the site's values as answers on the timeline. The website still gets the same link in the answer as `download`.
- Only a hook called with a key, or from your site's Worker, passes values on: from a browser anyone could put their own link or words in an email sent because of the event. A hook that takes calls without a key and names values to pass on is not ready to take calls until one of the two changes.
- The values also stay on the contact's timeline with the rest of the answers.

## The other answers on the event (1.10)
Whatever else the site sends, besides the email, name, phone and consent fields, also goes on the event as `answers`, so a notice to the team can show `{{event.answers.message}}` without anyone opening the CRM. The kernel marks such a notice as holding visitor text. To keep one large post from bloating every delivery, the event carries at most 50 answers (the first 50, in the order sent), each text cut to 1,000 characters (the kernel's per-value cut for notices), and only text, numbers and yes/no values; lists and nested objects are left off the event. The contact's timeline keeps every answer in full. A call with no other answers carries no `answers`. Whoever subscribes needs the event's read scope `crm.contacts.read`, which already covers the timeline.

## Contacts already there (1.7)

A call without the hook's key (from a browser) never changes a contact that is already there beyond its tags: it does not fill an empty name or phone, since anyone can make such a call with someone else's address. A call with the key fills an empty name or phone, never a stored one.

## Starting automations
- **Each time a hook is sent, through the Automations plugin.** An automation whose trigger is a website hook (`site-hooks.received`, filtered by the hook's trigger name) starts on every submission, under the automation's own rules for running again. A call with a phone number only starts it too, and the kernel sends no email because of it (the event says `emailTyped: false`); the automation's other steps still run.
- **Through the hook's tags, as an alternative.** An approved automation whose trigger is a tag being added (`crm.contact.tagged`) starts when a hook adds that tag. It fires only when the tag is new to the person: someone who already has the tag does not start it again. Tags are added only when the person typed an email address: a call with a phone number only (or matched by phone) adds no tags, so no tag starts an automation, and changes nothing on a contact it matches by phone, not even an empty name; it still saves a new contact by phone, puts the answers on the timeline and emits `site-hooks.received` with `emailTyped: false`.
- **In any other plugin.** A plugin that listens for `site-hooks.received` gets the contact, the trigger name (`trigger`), the hook's name (`hook`), `emailTyped`, and in `data` the values the hook passes on. `emailTyped` is false when the person gave only a phone number, and the kernel then sends no email because of the event.

## Permissions
- `store.write`: keeps the hooks themselves (a `hook` kind under Website): address, field mapping, consent wording, tags and the trigger name.
- `gate.share`: asks for approval of a hook that gives a file, and once it is approved, gives each visitor a download link to the approved version of that file, which works as long as the approval says (15 minutes unless the hook sets more, up to 30 days), and passes it on with the event.
- `inbound.receive`: answers your website's calls at `/_os/h/site-hooks/...`, and calls from your site's own Worker through the `Hooks` binding. An Owner makes the keys, and turns on calls without a key for the websites they list, under Plugins, Connected forms, Calls from outside.
- `crm.consent.write`: records the consent a person gave by ticking the box, with the hook's exact wording and its name as the source. It works only while answering a call, and it includes finding, saving and updating contacts with their tags.
- `crm.timeline.write`: keeps what the person sent, besides their email, name, phone and consent box, on their timeline.
- `events.emit`: emits `site-hooks.received` with the contact, the hook's name, its trigger name, `emailTyped` and the values the hook passes on, for plugins that listen for it.
- `events.subscribe`: hears `crm.contact.deleted`, so a contact deleted on request is taken off the hook's call records.

## What it sends or publishes
No email or page. It saves contacts, consent and timeline entries, adds tags and emits an event. A hook that gives a file hands out short-lived download links to it, only after its own sign-off. An automation that emails people when a hook adds a tag or emits its event sends only after its own sign-off.
