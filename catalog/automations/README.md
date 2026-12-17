# Automations

Email automations that open straight on their flowchart. Each automation has a trigger (a form sign-up, a new contact, a tag added or removed, a contact field change, or an email delivered, clicked or bounced) and a flow of steps: send an email template, wait, branch on what the contact did, loop back, end. An Owner or Marketer approves the automation as a whole, and the kernel then runs it for every contact it covers. The plugin also records deliveries, clicks, bounces and opens for each automation and shows them on its card and detail page.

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

## Changes from the original
- Author set to the opensignoff catalog; version raised to the next minor.
- No code changes were needed: the bundle held no site address, fixed ids or sender.
- The flowchart links to items of other plugins (`templates.template`, `landing-pages.page`, `segments.segment`, `campaigns.campaign`) when those are installed. Without them, emails show as "A template that no longer exists" and the trigger has no link; the automation itself still works.
