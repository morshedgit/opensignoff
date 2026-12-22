# Email Templates

Reusable emails, and one email footer you edit, with merge fields such as `{{first_name}}`, `{{name}}` and `{{email}}`, each with an optional fallback (`{{first_name|there}}`). You design the email in HTML with its images, and the app shows it as people will get it, with the HTML and plain text under Code. Campaigns and automations copy a template onto themselves before approval and fill in the merge fields for each person when they send.

Templates are under Marketing, Templates: the count of saved templates shows above the list, each template opens on its preview, and an empty list shows how to start. The plugin has nothing to set up, so its own screen (Plugins, Installed, Email Templates) has no pages (4.7).

## The email footer (4.8)
Every email opensignoff sends ends with the business name and address (Settings, Business) and, on marketing email, a line with the person's own unsubscribe link. The footer here lets you choose its wording and look: Marketing, Email footer holds its HTML and plain text, made the first time a template uses it with opensignoff's own wording. `{{business.name}}`, `{{business.address}}` and `{{unsubscribe_url}}` are filled in when each email goes; in the HTML `{{business.name}}` and `{{business.address}}` go in text and `{{unsubscribe_url}}` only as a link's whole address (`<a href="{{unsubscribe_url}}">unsubscribe</a>`). Whatever the footer leaves out, opensignoff still adds at the end, so no email goes without them.

- **Use the footer** (on a template) puts the footer at the end of its HTML (between two `templates:footer` comments) and plain text (after a `-- ` line), in place of the one it had. A template whose footer comments or plain-text footer were changed by hand is left as it is, and the message says why. Templates use one footer: the first one made. Campaigns and automations copy the template, so they send it too.
- **Update every template** (on the footer) puts the footer as it is now on each template that uses it, up to 400 a press (press again for the rest; the message says when it stopped). A campaign or automation already approved keeps the footer it was approved with until it is asked for again.

## Permissions
- `store.write`: to save templates (subject, HTML, plain text, notes) and the email footer, make copies of templates and put the footer on them.

## What it sends or publishes
Nothing. Templates are only drafts; a campaign or automation that uses one sends it, and that send waits for a sign-off.
