# opensignoff (early development)

Open-source, AI-first alternative to GoHighLevel for small businesses. A slim kernel that extends itself with AI-generated plugins, and nothing goes live without your sign-off. Built on Cloudflare.

**Status:** day zero. The design and the build plan are in [CLAUDE.md](CLAUDE.md).

## How it works

- A small **kernel** owns identity, contacts with their consent and one timeline, a store whose kinds plugins declare, durable workflows, events, the approval queue, and one gate for every email sent and page published.
- **Everything else is a plugin**: a bundle (`manifest.json`, `migrations/`, `ui.json`, `worker.ts`) that runs in a sandboxed Dynamic Worker with its own SQLite database and only the permissions its manifest declares.
- **Your AI writes the plugins.** opensignoff exposes an MCP server. Your AI client describes, generates and installs plugins through it, and orchestrates work across them.
- **Human sign-off.** Anything that publishes, sends, spends or installs waits in an approval queue.

## Install

You need git, Node 22.18 or later, and a Cloudflare account on Workers Paid. `vX.Y.Z` is the newest release tag.

```sh
git clone --branch vX.Y.Z https://github.com/morshedgit/opensignoff.git
cd opensignoff && npm ci && npm run setup
```

The first run asks a few questions, each with a default that Enter accepts: the hosts (`crm.example.com` for the app, `go.example.com` for public pages), the Worker name (`example-crm`), whether to send email through Cloudflare Email Service, and a vault key (paste the old one when moving from another install). It shows `SETUP_TOKEN` and `VAULT_KEY` once to save, then deploys and prints the address. To update: back up first (Settings, Backups), then `git fetch --tags && git checkout <newer tag> && npm ci && npm run setup`. An older tag does not run on a database a newer one has moved on (every request answers 503), so going back means restoring that backup. Setup warns when the checkout is not a release tag as tagged. Details: [docs/deploy.md](docs/deploy.md).

## License

[AGPL-3.0](LICENSE)
