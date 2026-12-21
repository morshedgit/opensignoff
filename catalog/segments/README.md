# Segments

Groups of contacts. A segment holds the people you list by email, plus, when you set rules, everyone who matches all of them: tags (typed as comma-separated text, such as `newsletter, vip`) and recent activity on the contact's timeline (shown in plain words). Each segment shows its members as they are right now, with a count, and names any listed address that is not a contact yet. Campaigns send to a segment; the segment itself sends nothing.

## Where it shows (4.4)
Segments are under Marketing, Segments: the number of segments and of people in them (also on Home) show above the list, and an empty list shows how to start. The plugin's own screen (Plugins, Installed, Segments) has no pages: there is nothing to set up there.

## Limits (4.3.1)

One action may make 500 kernel calls, so emails are looked up at most 400 at a time (a longer list is refused with that number), the people list shows the first 400 and its last row says how many there are, and the lists and counts of segments read the first 400 and say there are more.

## Permissions
- `store.write`: to save segments (name, description, listed people, rules) and change who is listed.
- `crm.contacts.read`: to find contacts by email and by tag, and show each member's name and address.
- `crm.timeline.read`: to check activity rules, such as "opened an email in the last 30 days", against each contact's timeline.
- `events.subscribe`: to hear `crm.contact.deleted`, so a contact deleted on request is taken off every segment that listed them.

## What it sends or publishes
Nothing. It only groups contacts. A campaign that uses a segment sends to its members, and that send waits for a sign-off.
