# opensignoff (early development)

Open-source, AI-first alternative to GoHighLevel for small businesses. A slim kernel that extends itself with AI-generated plugins, and nothing goes live without your sign-off. Built on Cloudflare.

**Status:** day zero. The design and the build plan are in [CLAUDE.md](CLAUDE.md).

## How it works

- A small **kernel** owns identity, the business graph (contacts, companies, deals, one timeline), durable workflows, events and the approval queue.
- **Everything else is a plugin**: a four-file bundle (`manifest.json`, `schema.sql`, `ui.json`, `worker.ts`) that runs in a sandboxed Dynamic Worker with its own SQLite database and only the permissions its manifest declares.
- **Your AI writes the plugins.** opensignoff exposes an MCP server. Your AI client describes, generates and installs plugins through it, and orchestrates work across them.
- **Human sign-off.** Anything that publishes, sends, spends or installs waits in an approval queue.

## License

[AGPL-3.0](LICENSE)
