# Forms

Forms for your website, each one a small page at `/forms/<address>` on your public host (for example `https://go.example.com/forms/newsletter`). A form holds its own HTML (fields, wording, styles); the plugin only checks what the kernel needs: exactly one `<form>`, a required field named `email`, and, when there is consent text, a `consent` checkbox with those exact words on the page. Each form's screen shows it as visitors will see it (light, dark and on a phone), where it stands, and a snippet to embed it on any page. Sign-ups are counted by form address and time only, never by contact.

## Where it shows (1.6)
Forms are under Marketing, Forms: the sign-ups of the last 7 days, the live forms and all sign-ups show above the list, each form opens on its preview and how to add it, and an empty list shows how to start. The plugin's own screen (Plugins, Installed, Forms) has no pages: there is nothing to set up there.

## The full address and the embed snippet (1.5)
The form's screen shows its full address on your public host, and the embed snippet frames it from there, so the snippet works on your main site, which opensignoff never touches. Needs opensignoff v0.22 or later (`ctx.publicUrl`).

## Permissions
- `store.write`: keeps the forms themselves (a `form` kind under Marketing) and updates their status.
- `gate.publish`: asks an Owner to put a form live at `/forms/<address>`, and takes it down again.
- `events.subscribe`: receives `form.sent` for its own forms to count sign-ups.

## What it sends or publishes
Each form is published as a page at `/forms/<address>` on your public host (for example `https://go.example.com/forms/newsletter`). Nothing goes live until an Owner approves it in Approvals; after any change to a live form, the site keeps the approved version until the new one is approved. Taking a form down is immediate. The kernel records the contacts who send the form, with the consent text and tags set on it. The plugin sends no emails.
