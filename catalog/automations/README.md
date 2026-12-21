# Automations

Email automations that open straight on their flowchart. Each automation has a trigger (a form sign-up, a new contact, a tag added or removed, a contact field change, an email delivered, clicked or bounced, or any event another installed plugin reports about a contact, such as a website form it received) and a flow of steps: send an email template, wait, branch on what the contact did, loop back, end. An Owner or Marketer approves the automation as a whole, and the kernel then runs it for every contact it covers. The plugin also records deliveries, clicks, bounces and opens for each automation and shows them on its card and detail page.

**Tell the team** (a second kind): an email to your own people (fixed addresses, or everyone with a role) each time an event happens, such as a website hook call. An Owner approves who is told, the subject and the text ("Ask to turn on"); opensignoff then sends it itself, as plain text, at most 100 times and 200 emails a day per notice. When it fills in what a visitor sent, it ends with a line saying so. It goes only to your team, so it needs no consent and has no unsubscribe link.

**Lists other plugins provide** (issue #436): an email template may hold a section such as `{{#list.latest-posts.posts}}<p><a href="{{item.url}}">{{item.title}}</a></p>{{/list.latest-posts.posts}}`, for a list a plugin declares (here the catalog plugin Latest Posts), and the automation's flow names the list once, `"lists": { "latest-posts.posts": { "count": 3 } }`. opensignoff asks that plugin for the items each time it sends (with a short cache), so new items need no new approval; changing the list, the count or the section's markup does, and so does an update of that plugin that changes the list. A list's text has any web address in it removed, and `{{item.<field>}}` goes only in text or as a whole `href` or `src` value; an image may be empty, so use `<img src="{{item.image}}">` only when the provider always gives one. Campaigns refuse a template with a list section, since only automations fill it in.

## Where it shows (2.9)
Automations are under Marketing, Automations: how many are on, the emails sent and the links clicked show above the list (the emails sent also on Home), and an empty list shows how to start. The plugin's own screen (Plugins, Installed, Automations) has no pages: there is nothing to set up there.

## Permissions
- `store.write`: keeps the automations (trigger, flow, sender, status, notes) in the store, and reads templates, landing pages, segments and campaigns to link them from the flowchart.
- `gate.send`: asks for approval of an automation, reads its send status and count, and reads the list of events that can start an automation (the trigger catalogue) to show each trigger in plain words.
- `crm.contacts.read`: shows the name and email of each contact on the Engagement table.
- `events.subscribe`: listens for email delivered, clicked, bounced and opened events to record engagement, and for deleted contacts to remove their rows.
- `forms.read`: lets a form sign-up (`form.sent`) start an automation.

## What it sends or publishes
Emails, built from Email Templates, to the contacts an automation covers. Nothing is sent until an Owner or Marketer approves the automation ("Ask to turn on"); a change to an approved automation turns it off until it is approved again. Sends are marketing email and follow the kernel's consent, unsubscribe and sending limits. A team notice is sent by opensignoff, not the plugin, only to the addresses and roles an Owner approved; a change to it turns it off until it is approved again.

## Settings
None. The sender is a field on each automation; empty means the workspace's default sender.
