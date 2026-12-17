# Forms

Forms for your website, each one a small page at `/forms/<address>` on your site. A form holds its own HTML (fields, wording, styles); the plugin only checks what the kernel needs: exactly one `<form>`, a required field named `email`, and, when there is consent text, a `consent` checkbox with those exact words on the page. Each form's screen shows it as visitors will see it (light, dark and on a phone), where it stands, and a snippet to embed it on any page. Sign-ups are counted by form address and time only, never by contact.

## Permissions
- `store.write`: keeps the forms themselves (a `form` kind under Marketing) and updates their status.
- `gate.publish`: asks an Owner to put a form live at `/forms/<address>`, and takes it down again.
- `events.subscribe`: receives `form.sent` for its own forms to count sign-ups.

## What it sends or publishes
Each form is published as a page at `/forms/<address>` on your site (for example `https://example.com/forms/newsletter`). Nothing goes live until an Owner approves it in Approvals; after any change to a live form, the site keeps the approved version until the new one is approved. Taking a form down is immediate. The kernel records the contacts who send the form, with the consent text and tags set on it. The plugin sends no emails.

## Changes from the original
- Removed the original site's domain from the code, the manifest and the screens. The plugin no longer needs to know the site's domain: addresses are shown as paths on the business site (`/forms/<address>`), and the embed snippet already uses a relative path.
- Neutral wording in the manifest and screens ("your site" instead of a named site); author set to the catalog.
- Version 1.4.0 (from 1.3.0). Migrations unchanged.
