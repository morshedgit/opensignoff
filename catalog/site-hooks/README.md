# Site hooks

Your website's own forms keep doing what they do (a thank-you, a download, a longer process) and also send opensignoff what it needs. Each hook is one place your site sends to, such as a contact form or a download request, called at `/_os/h/site-hooks/<address>` on your site. On each call a live hook saves the person as a contact with the hook's tags, records their consent to marketing email only when they typed their email address and ticked the box, keeps the rest of what they sent on the contact's timeline, and emits `site-hooks.received`. A call never changes a contact's stored email or name, and a phone that already belongs to another contact is not added. A call from your site's server with a key gets a receipt (`receiptId`, `contactId`, and `consent`: `recorded`, `not-given` or `not-recorded`), and `GET /_os/h/site-hooks/receipts/<id>` with the key gives its status. A call from a visitor's browser without a key gets only `{ "ok": true }` or an error code, the same whether or not the person was already known. An AI client sets hooks up; each hook's screen says in plain words what it does, with its last 7 days, and folds the technical details.

## Starting automations
- **Each time a hook is sent, through the Automations plugin.** An automation whose trigger is a website hook (`site-hooks.received`, filtered by the hook's trigger name) starts on every submission, under the automation's own rules for running again. A call with a phone number only starts it too, and the kernel sends no email because of it (the event says `emailTyped: false`); the automation's other steps still run.
- **Through the hook's tags, as an alternative.** An approved automation whose trigger is a tag being added (`crm.contact.tagged`) starts when a hook adds that tag. It fires only when the tag is new to the person: someone who already has the tag does not start it again. Tags are added only when the person typed an email address: a call with a phone number only (or matched by phone) adds no tags, so no tag starts an automation, and changes nothing on a contact it matches by phone, not even an empty name; it still saves a new contact by phone, puts the answers on the timeline and emits `site-hooks.received` with `emailTyped: false`.
- **In any other plugin.** A plugin that listens for `site-hooks.received` gets the contact, the trigger name (`trigger`), the hook's name (`hook`) and `emailTyped`. `emailTyped` is false when the person gave only a phone number, and the kernel then sends no email because of the event.

## Permissions
- `store.write`: keeps the hooks themselves (a `hook` kind under Marketing): address, field mapping, consent wording, tags and the trigger name.
- `inbound.receive`: answers your website's calls at `/_os/h/site-hooks/...`. An Owner makes the keys, and turns on calls without a key for the websites they list, under Plugins, Site hooks, Calls from outside.
- `crm.consent.write`: records the consent a person gave by ticking the box, with the hook's exact wording and its name as the source. It works only while answering a call, and it includes finding, saving and updating contacts with their tags.
- `crm.timeline.write`: keeps what the person sent, besides their email, name, phone and consent box, on their timeline.
- `events.emit`: emits `site-hooks.received` with the contact, the hook's name, its trigger name and `emailTyped`, for plugins that listen for it.
- `events.subscribe`: hears `crm.contact.deleted`, so a contact deleted on request is taken off the hook's call records.

## What it sends or publishes
Nothing. It saves contacts, consent and timeline entries, adds tags and emits an event. An automation that emails people when a hook adds a tag or emits its event sends only after its own sign-off.
