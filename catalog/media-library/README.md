# Media Import

Copies an image or file from a listed website (Unsplash and Pexels out of the box) into the workspace's Media by its https address, and keeps a list of what it brought in. It also adds a Gallery & Lightbox view to Media: a grid of files with search, an image/other filter, zoom, and keyboard navigation. A Files in Media card can sit on the Home page.

## Permissions
- `media.read`: counts the files in Media and lists them in the Gallery & Lightbox view.
- `media.import`: copies a file from a listed website into Media.

It may fetch only from `images.unsplash.com` and `images.pexels.com`.

## What it sends or publishes
Nothing. Imported files go into the workspace's own Media; nothing leaves the workspace. Only an Owner or Marketer can run an import.

## Settings
None. To import from your own site or another image host, add that host to `http.allowedHosts` in `manifest.json` and upgrade the plugin (the new host is shown on the consent screen).

## Changes from the original
- Removed the original business's own website from the allowed hosts and the description; Unsplash and Pexels stay.
- The import confirmation no longer points to another workspace plugin's templates; it says to find the file in Media.
- Author set to the opensignoff catalog; version 2.2.0.
- Migrations are unchanged, so an installed copy upgrades in place.
