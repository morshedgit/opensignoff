# Site hooks

Your website's own forms keep doing what they do (a thank-you, a download, a longer process) and also send opensignoff what it needs. Each hook is one place your site sends to, such as a contact form or a download request, called at `/_os/h/site-hooks/<address>` on your site. On each call a live hook saves the person as a contact with the hook's tags, records their consent to marketing email only when they ticked the box, keeps the rest of what they sent on the contact's timeline, and emits `site-hooks.received` so the automations you approved can start. A call from your site's server with a key gets a receipt (`receiptId`, `contactId`, and `consent`: `recorded`, `not-given` or `not-recorded`), and `GET /_os/h/site-hooks/receipts/<id>` with the key gives its status. A call from a visitor's browser without a key gets only `{ "ok": true }` or an error code, never whether the person was already known. An AI client sets hooks up; each hook's screen says in plain words what it does, with its last 7 days, and folds the technical details.

## Permissions
- `store.write`: keeps the hooks themselves (a `hook` kind under Marketing): address, field mapping, consent wording, tags and the name automations listen for.
- `inbound.receive`: answers your website's calls at `/_os/h/site-hooks/...`. An Owner makes the keys, and turns on calls without a key for the websites they list, under Plugins, Site hooks, Calls from outside.
- `crm.consent.write`: records the consent a person gave by ticking the box, with the hook's exact wording and its name as the source. It works only while answering a call, and it includes saving and updating contacts with their tags.
- `crm.timeline.write`: keeps what the person sent, besides their email, name, phone and consent box, on their timeline.
- `events.emit`: emits `site-hooks.received` with the contact, the hook's name and its trigger name, so an approved automation can start.
- `events.subscribe`: hears `crm.contact.deleted`, so a contact deleted on request is taken off the hook's call records.

## What it sends or publishes
Nothing. It saves contacts, consent and timeline entries, and emits an event. An automation that emails people when a hook is called sends only after its own sign-off.
