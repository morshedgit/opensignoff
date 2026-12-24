# Transactional Email

Email each person their own message: their booking link, their access code, their appointment time. A message is a subject and a text (and optional HTML) with merge fields filled in from the person's own contact: `{{first_name}}`, `{{name}}`, `{{email}}`, `{{phone}}`, and three details this plugin keeps on each contact, `{{link}}`, `{{code}}` and `{{details}}`. Any merge field can have a fallback, such as `{{first_name|there}}`. An Owner or a Marketer sets a person's details with **Set personal details** on their contact, or an AI client runs the same action.

There are two kinds of message, both under Operations:

- **Triggered email**: goes to a person when something happens to them. The trigger is one of: a tag is added to the contact (`{"event": "crm.contact.tagged", "filter": "booked"}`), the contact is added, a contact detail changes (for example their personal link is set: `{"event": "crm.contact.field_changed", "filter": "transactional-email.link"}`), they send a form on your site (`{"event": "form.sent", "filter": "/sign-up"}`), or the Site hooks plugin reports them (`{"event": "site-hooks.received", "filter": {"hook": "booking"}}`).
- **Email to a list**: goes to the people you choose, a list of contacts or a search such as `{"tags": ["booked"]}`, fixed when you ask for approval. Send now mails 50 at a time.

Above both lists are two counts for the plugin as a whole: transactional emails sent, and those held (a detail missing, skipped, failed or cancelled). Each message opens on its samples.

A triggered email goes once each time its trigger fires for a person: each tag added, form sent or hook call sends its own email, and the same event delivered twice sends one. An email to a list goes to each person once. A person whose message needs a detail they do not have (say `{{link}}` with no fallback) is held, not sent a blank; the message's People list says why, and the next trigger (or Send now) tries again once the detail is set. The samples on the approval card and on each message show it as a few real people get it, each with their own details.

## A queued email that did not go (1.6)
When the workspace's daily sending limit is reached, an email waits for the next day (People shows it as Waiting). opensignoff may still not send it then: the approval was withdrawn or the message changed, the person's address changed, or the channel failed. The plugin now reads how each waiting email of its own ended (`GATE.sendStatus`) before it shows People or its counts, and before it sends that message to that person again, so People says Cancelled, Skipped or Failed with opensignoff's reason, the held count includes it, and the next time the trigger fires (or Send now, for a list) the person gets it. Before 1.6 such an email stayed Waiting for ever, and cancelled emails were not counted as held.

## One checker (1.5)
Asking for approval checks the message with opensignoff's own placeholder checker (`GATE.checkPlaceholders`, the one it uses for its own emails), so the rules below are the core's: a merge field must be one of those above or a value the trigger's event declares; a web address value goes only as the whole quoted `href` of `<a>` or `<area>` or `src` of `<img>`, or in the text part; a value from the event may follow a fixed address in one (`https://example.com/p/{{event.code}}`, encoded); for an event a visitor can cause, a subject uses only a value the emitting plugin makes itself; and an HTML part that holds an event value must be one a browser reads one way (every tag and quoted value closed, no `<svg>` or `<math>`). Before 1.5 the plugin accepted some of these: a web address value in the subject or in the HTML's text, an event value as the `href` or `src` of an element other than `<a>`, `<area>` and `<img>`, a fallback over 40 characters, and an HTML part with `<svg>`, `<math>` or an unclosed tag beside an event value. A misplaced `{{business.name}}`, `{{business.address}}` or `{{unsubscribe_url}}` is refused too, instead of being left out when the email goes. When the email goes, each event value in the HTML is filled by where the core reads it (text, a whole address, or after a fixed `http` or `https` host, encoded), not by the plugin's own reading of the HTML, so the two cannot disagree; the fixed host before a value must be plain (letters, digits, dots, hyphens, an optional port), with no `\\`, `&`, `%` or `@` before the value.

## Where it shows (1.4)
Both kinds are under Operations: the emails sent and held show above each list (the plugin's totals), and each message opens on the email as people get it, which the approval card shows too. The plugin's own screen (Plugins, Installed, Transactional Email) has no pages: there is nothing to set up there.

## Names a visitor typed (1.2)

A contact's name, email and phone may be what a visitor typed on a public form, so they are filled in as text and never made a link in the HTML made from the text. A name with a web address or a host name in it is left out, as if the person had none: the fallback is used, or the email is held. In a subject, a contact's name, email or phone is used only when it looks like a name (letters, digits, spaces and `. ' - ,`), and a value from the event only when it holds no web address or host name; otherwise its fallback, or nothing. Since 1.5 the ask also refuses, for an event a visitor can cause (a form, a hook), an event value in the subject that the emitting plugin does not make itself (its `ownValues`), and a web address value in the subject.

## Values from the event (1.1)

A triggered email can also use a value that comes with the event that sends it: `{{event.<name>}}`. A Site hooks hook can pass on a link, a code and details the site sends for the person (`{{event.link}}`, `{{event.code}}`, `{{event.details}}`), and a form sent on your site carries each answer by its name (`{{event.company}}`, as text). So a site that prepares a link for someone, even days later, calls its hook with their email and the link, and the person gets their own link.

- Each value has a type its event declares: text, a web address or a number. Only a web address value may be a link's or an image's address (`<a href="{{event.link}}">`); text is never made a link, in the HTML made from the text either. Every value is escaped.
- Asking for approval refuses a name the trigger's event does not carry, and text used as a link's address. The samples on the approval card list the values the message uses, with example values in their place.
- An event that does not carry a value the message needs (and no fallback, such as `{{event.code|none}}`) holds the email for that person; the People list says why, and the next event for them tries again.
- The values come from whoever caused the event (your website, or a visitor who sent a form), not from the contact, and are not kept on the contact.
- Each hook call sends its own email: a second call with a new link for the same person sends them the new link.

## What transactional means here

Transactional email is a message a person needs about their own matter: a booking confirmation, their link or code, their receipt, a change to their appointment, the download they asked for. It is sent **without checking marketing consent**, so it must carry no promotions: no offers, no discounts, no "you may also like", no newsletter content. Anything promotional belongs in Campaigns or Automations, which send only to people who agreed to marketing email. The approval card says the purpose plainly ("Transactional"), and so do the samples.

The kernel still applies its rules to every transactional email: an address that hard-bounced is never emailed, the per-person daily limit (Settings, Sending limits) holds, and the business name and address go at the bottom. A person who unsubscribed from marketing still gets transactional email, as they asked for the matter it is about. A spam complaint does not stop transactional email either: only a hard bounce does.

## Permissions
- `store.write`: keeps the messages (triggered emails and emails to a list) in the store.
- `gate.send`: asks for approval of a message and sends each person their own email under it, once approved.
- `crm.contacts.read`: reads each person's name, email and phone to fill in the message, finds sample people for the card, and receives the contact events that can trigger a message.
- `crm.fields.write`: keeps each person's personal link, code and details on their contact, and reads them to fill in the message.
- `forms.read`: lets a form sent on your site trigger a message.
- `events.subscribe`: listens for the triggers (a tag added, a contact added or changed, a form sent, a Site hooks call) and forgets a contact who is deleted.

## What it sends or publishes
Transactional email, one person at a time, each filled in with that person's own details. Nothing goes out until an Owner or a Marketer approves the message in Approvals; the approval covers exactly its subject, text, HTML, sender and trigger (or list), and any change ends it until it is approved again. Each person gets a message at most once. No marketing consent is checked, so a message must not carry promotions; hard-bounced addresses are skipped and the per-person daily limit applies.

## Settings
None. The optional "Send from" field on each message takes an approved sender address; left empty, the workspace's default sender is used.
