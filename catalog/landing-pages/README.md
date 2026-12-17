# Landing Pages

Pages for your public site, each a whole HTML document at a path you choose, such as `/offer`. A page can carry a form that adds the people who send it to your contacts, with your consent wording and tags. Each page shows as a card with its address, status and sign-ups this week, and the plugin counts sign-ups by day. Automations that run on a page's form live in the Automations plugin.

## Permissions
- `store.write`: keeps your pages (path, title, HTML, form settings, status) in the store.
- `gate.publish`: asks to publish a page and takes a page down.
- `crm.contacts.read`: needed to receive the contact-deleted event, so it can delete what it kept about that person.
- `events.subscribe`: receives form posts on its pages (to count sign-ups) and contact deletions.
- `crm.fields.write`: keeps two details on contacts from the page's address: the first `utm_source` and the latest `utm_campaign`.

## What it sends or publishes
Pages on your public site. "Ask to publish" puts the page, exactly as stored, in Approvals; it goes live only after an Owner approves it. "Take down now" removes a live page at once. It sends no messages.

## Changes from the original
- Removed the contact fields and form handling of one specific campaign page (a regional list of areas and a set of topic choices saved on the contact); the form answers of any page now reach automations through the Automations plugin instead.
- The example path and the author are neutral; comments and the card's fallback title speak of pages, not emails.
