# Email Templates

Reusable emails with merge fields such as `{{first_name}}`, `{{name}}` and `{{email}}`, each with an optional fallback (`{{first_name|there}}`). You design the email in HTML with its images, and the app shows it as people will get it, with the HTML and plain text under Code. Campaigns and automations copy a template onto themselves before approval and fill in the merge fields for each person when they send.

Templates are under Marketing, Templates: the count of saved templates shows above the list, each template opens on its preview, and an empty list shows how to start. The plugin has nothing to set up, so its own screen (Plugins, Installed, Email Templates) has no pages (4.7).

## Permissions
- `store.write`: to save templates (subject, HTML, plain text, notes) and make copies of them.

## What it sends or publishes
Nothing. Templates are only drafts; a campaign or automation that uses one sends it, and that send waits for a sign-off.
