# Backup to Google Drive

Saves your workspace's encrypted backups to a folder in your Google Drive, and fetches them back for the monthly self-check and for a restore. opensignoff makes and encrypts every backup itself (Settings, Backups); this plugin only carries the sealed files to Drive. It cannot read them, and Google cannot either. It sees only the files and folders it made in the Drive, never anything else there. Its screen, under Settings, Plugin settings, Backup to Google Drive (and on the plugin's own page), says in plain words where the backups go ("Saves your encrypted backups to the folder opensignoff-backups in Google Drive"), the last upload and its size, and folds the setup steps and technical details.

## How it works
- The folder is the name an Owner types when choosing this plugin under Settings, Backups. The plugin makes it in My Drive at the first backup, or finds the one it made before (also from a new workspace that restores from it).
- Each backup is one file per part and one manifest, named `<backup id>/part-…` and `<backup id>/manifest.json`, side by side in the folder. Parts are uploaded with Drive's resumable upload in chunks of 4 MB, and resumed from where Drive says it got to after an error.
- Retention (Settings, Backups) deletes old backups through the plugin, only inside its folder and only files it made. The folder and every file carry a private marker (`appProperties` `opensignoff=backup`), and every search asks for it, so even a key with a broader Drive scope touches only these.
- Google's access tokens last about an hour. opensignoff keeps the client id, client secret and refresh token in its encrypted vault, gets a new access token from `https://oauth2.googleapis.com/token` when the old one is about to expire or is refused, and adds it to each request. The plugin never sees any of them.

## Setting it up
Do this once, as an Owner, with the Google account whose Drive keeps the backups.

1. In the Google Cloud console (`https://console.cloud.google.com`), make a project or pick one, and turn on the **Google Drive API** (APIs & Services, Library).
2. Set up the **OAuth consent screen** (Google Auth Platform, Branding and Audience). Choose External unless you use Google Workspace and want Internal. Under Data Access add one scope: `https://www.googleapis.com/auth/drive.file`. **Publish the app** ("In production"): while an External app is in Testing, Google ends its refresh tokens after 7 days and backups stop. Google lists `drive.file` as a non-sensitive scope, so publishing should need no security review.
3. Under Clients, make an **OAuth client ID** of type **Web application**. Add `https://developers.google.com/oauthplayground` as an authorized redirect URI (for step 4). Note the client id and the client secret.
4. Get a **refresh token** for that client. One way is the OAuth 2.0 Playground (`https://developers.google.com/oauthplayground`): open its settings (the gear), tick "Use your own OAuth credentials" and paste the client id and secret; in step 1 type the scope `https://www.googleapis.com/auth/drive.file` and authorize with the Google account for the backups; in step 2 press "Exchange authorization code for tokens" and copy the refresh token. Any OAuth tool that asks for `access_type=offline` gives one too.
5. Install this plugin from the Catalog (Plugins, Catalog in the menu) and approve it. Then on its screen open **About this plugin**, **Keys it uses**, and connect `google` with the client id, the client secret and the refresh token. They are stored encrypted and never shown again.
6. In **Settings, Backups**, choose "Backup to Google Drive" as the destination and type a folder name, such as `opensignoff-backups`. An Owner approves it once. A different folder, or a version of this plugin that reaches other web addresses, needs a new approval.

For example, with the folder `opensignoff-backups`, a backup made for a workspace at `https://admin.example.com` lands in My Drive, `opensignoff-backups`, as `<backup id>/manifest.json` and its parts.

To restore into a new workspace, install this plugin there, connect the same OAuth client and a refresh token for the same Google account, choose the same folder and approve it; Settings, Backups then lists the backups in it. Use the same OAuth client (or at least the same Google Cloud project): with `drive.file`, Drive shows an app only the files that app made.

## Permissions
- `backup.destination`: stores the workspace's encrypted backups in Google Drive, once an Owner approves it as the destination. In those calls it gets only encrypted files and can reach only `www.googleapis.com`, through opensignoff, which adds the Google key; outside them it has no network at all.
- The key `google` is an OAuth 2.0 client with the Google scope `https://www.googleapis.com/auth/drive.file`. That scope lets it make files and folders in the Drive and see, change and delete only those it made. It is the narrowest Drive scope that can store files; the plugin asks for nothing else.

## What it sends or publishes
Nothing to people. It uploads the encrypted backup files to the Owner's own Google Drive folder after an Owner approves it as the backup destination, and deletes old ones there as the retention settings say.
