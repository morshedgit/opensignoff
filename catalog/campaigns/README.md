# Campaigns

Email one segment with one template. Prepare copies the template's subject, HTML and plain text and the segment's current members onto the campaign, one approval covers everyone on it, and Send mails them in batches of 50 while progress shows on the campaign and in Activity. Each person's result (sent, skipped, failed) and the deliveries, clicks, bounces and opens the kernel reports are listed on the campaign.

It reads templates from the `templates` plugin (`templates.template`) and segments from the `segments` plugin (`segments.segment`), so install those first.

## Permissions
- `store.write`: keeps campaigns as items in the store and reads the linked templates and segments.
- `crm.contacts.read`: finds a segment's members and fills merge fields (`{{first_name}}`, `{{name}}`, `{{email}}`) for each person.
- `crm.timeline.read`: lets segments with event rules ("did X within N days") be resolved to contacts.
- `gate.send`: asks for approval and sends the approved email to each person on the campaign.
- `activity.report`: shows a send's progress and result in Activity.
- `workflows.run`: runs the send in batches a few seconds apart.
- `events.subscribe`: records email deliveries, clicks, bounces and opens, and forgets a contact who is deleted.

## What it sends or publishes
Marketing email to the contacts a campaign was prepared for. Nothing goes out until an Owner or a Marketer approves the campaign in Approvals; the approval covers exactly the subject, content, sender and recipients on the campaign. A person never gets the same campaign twice, and people without marketing consent or who unsubscribed are skipped by the kernel.

## Settings
None. The optional "Send from" field on each campaign takes an approved sender address; left empty, the workspace's default sender is used.

## Changes from the original
- The "Send from" field no longer names a fixed default address; it now says the workspace's default sender is used.
- Author set to the opensignoff catalog; version raised to 5.6.0.
- The version number was removed from the worker's opening comment.
