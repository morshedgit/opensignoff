# Landing Pages

Pages for your public site, each a whole HTML document at a path you choose, such as `/offer`. A page can carry a form that adds the people who send it to your contacts, with your consent wording and tags. Each page shows as a card with its address, status and sign-ups this week, and the plugin counts sign-ups by day. Automations that run on a page's form live in the Automations plugin.

## Where it shows (4.7)
Pages are under Website, Landing pages: the form sign-ups of the last 7 days (also on Home), the live pages and all sign-ups show above the list, each page opens on its preview, and an empty list shows how to start. The plugin's own screen (Plugins, Installed, Landing Pages) has no pages: there is nothing to set up there.

## Taking a page down (4.6)

The page keeps the address it went live at (Live at), from the approval. Take down uses that address, even if the path was edited since, and the status changes only after the kernel's answer. While a page is live, asking to publish it at another path is refused: take it down first, or set the path back.

## Permissions
- `store.write`: keeps your pages (path, title, HTML, form settings, status) in the store.
- `gate.publish`: asks to publish a page and takes a page down.
- `crm.contacts.read`: needed to receive the contact-deleted event, so it can delete what it kept about that person.
- `events.subscribe`: receives form posts on its pages (to count sign-ups) and contact deletions.
- `crm.fields.write`: keeps two details on contacts from the page's address: the first `utm_source` and the latest `utm_campaign`.

## What it sends or publishes
Pages on your public site. "Ask to publish" puts the page, exactly as stored, in Approvals; it goes live only after an Owner approves it. "Take down now" removes a live page at once. It sends no messages.
