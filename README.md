# opensignoff (early development)

Open-source, AI-first alternative to GoHighLevel for small businesses. A slim kernel that extends itself with AI-generated plugins, and nothing goes live without your sign-off. Built on Cloudflare.

**Status:** day zero. The design and the build plan are in [CLAUDE.md](CLAUDE.md).

## How it works

- A small **kernel** owns identity, contacts with their consent and one timeline, a store whose kinds plugins declare, durable workflows, events, the approval queue, and one gate for every email sent and page published.
- **Everything else is a plugin**: a bundle (`manifest.json`, `migrations/`, `ui.json`, `worker.ts`) that runs in a sandboxed Dynamic Worker with its own SQLite database and only the permissions its manifest declares.
- **Your AI writes the plugins.** opensignoff exposes an MCP server. Your AI client describes, generates and installs plugins through it, and orchestrates work across them.
- **Human sign-off.** Anything that publishes, sends, spends or installs waits in an approval queue.

## License

[AGPL-3.0](LICENSE)
