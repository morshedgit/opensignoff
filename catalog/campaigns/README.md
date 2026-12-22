# Campaigns

Email one segment with one template. Prepare copies the template's subject, HTML and plain text and the segment's current members onto the campaign, one approval covers everyone on it, and Send mails them in batches of 50 while progress shows on the campaign and in Activity. Each person's result (sent, skipped, failed) and the deliveries, clicks, bounces and opens the kernel reports are listed on the campaign.

It reads templates from the `templates` plugin (`templates.template`) and segments from the `segments` plugin (`segments.segment`). Its manifest lists both as required (`uses`); it can be installed before them, and works once they are installed too.

## Where it shows (5.8)
Campaigns are under Marketing, Campaigns: the emails sent, links clicked, campaigns waiting for approval and drafts to finish show above the list (sent and waiting also on Home), each campaign opens on the email as people get it, which the approval card shows too, and an empty list shows how to start. The plugin's own screen (Plugins, Installed, Campaigns) has no pages: there is nothing to set up there.

## Checked merge fields (5.10)
Prepare checks the template with opensignoff's own placeholder checker (`GATE.checkPlaceholders`, the one it uses for its own emails): a campaign fills `{{first_name}}`, `{{name}}` and `{{email}}` (each with an optional fallback such as `{{first_name|there}}`) and the footer's placeholders, and Prepare names anything else in `{{ }}` instead of sending it as written, as well as a footer placeholder in a place where it would be left out. Before 5.10 a name it does not fill (such as `{{phone}}` or `{{field.<plugin>.<name>}}`) or one with a fallback over 40 characters went out as its fallback or empty, and a misplaced footer placeholder was left out when the email went.

## The footer (5.9)
A template may place the email footer itself, as the `templates` plugin's footer does: `{{business.name}}`, `{{business.address}}` and `{{unsubscribe_url}}` go to opensignoff as written, which fills them for each person and adds at the end only what the email does not place. A merged value has every `{{` broken (`&#123;{` in the HTML, `{ {` in the text), so a contact's name can never become one of them.

## Skipped people and names (5.7)

A person the kernel skips (no marketing consent, unsubscribed, a suppressed address) is not tried again (a send the kernel cancelled, as when no email channel is set up, is tried again on the next Send), and once everyone approved was sent or skipped the campaign moves to Sent and shows "Sent to X, skipped Y". A name with a web address or a host name in it (which a visitor could type on a form) is left out of the email, and a subject takes a merged value only when it looks like a name. Long lists stay under the 500 kernel calls one action may make: the recipients list shows the first 400 and its last row says how many there are, and the counts read the first 400 campaigns and say there are more.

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
