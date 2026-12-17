# Automations

Email automations that open straight on their flowchart. Each automation has a trigger (a form sign-up, a website hook, a new contact, a tag added or removed, a contact field change, or an email delivered, clicked or bounced) and a flow of steps: send an email template, wait, branch on what the contact did, loop back, end. An Owner or Marketer approves the automation as a whole, and the kernel then runs it for every contact it covers. The plugin also records deliveries, clicks, bounces and opens for each automation and shows them on its card and detail page.

## Website hooks
With the catalog plugin Site hooks installed, an automation can start each time someone sends one of your website's hooks: its trigger is `{ "event": "site-hooks.received", "filter": "<the hook's trigger name>" }` (or a list of names, or `"*"` for any hook). A hook may receive a phone number only and match it to a contact whose email address the person never typed. So when it is asked to turn on, an automation on a website hook runs only for people who typed their email (`emailTyped: true` is added to the filter and shown on the approval card), unless its filter already says `"emailTyped"` itself. A second submission from the same person starts it again once their earlier run has ended, unless the flow says `"reentry": "once"`.

## Permissions
- `store.write`: keeps the automations (trigger, flow, sender, status, notes) in the store, and reads templates, landing pages, segments and campaigns to link them from the flowchart.
- `gate.send`: asks for approval of an automation and reads its send status and count.
- `crm.contacts.read`: shows the name and email of each contact on the Engagement table.
- `events.subscribe`: listens for email delivered, clicked, bounced and opened events to record engagement, and for deleted contacts to remove their rows.
- `forms.read`: lets a form sign-up (`form.sent`) start an automation.

## What it sends or publishes
Emails, built from Email Templates, to the contacts an automation covers. Nothing is sent until an Owner or Marketer approves the automation ("Ask to turn on"); a change to an approved automation turns it off until it is approved again. Sends are marketing email and follow the kernel's consent, unsubscribe and sending limits.

## Settings
None. The sender is a field on each automation; empty means the workspace's default sender.
