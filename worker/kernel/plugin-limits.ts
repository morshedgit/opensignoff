// A separate file so plain Node tests can import it.
// Per-invocation resource limits for every plugin Dynamic Worker (issue #15;
// field names and units from the Dynamic Workers "Custom resource limits"
// docs: `cpuMs` is CPU milliseconds, not wall time, and `subRequests` counts
// outbound calls including calls to the kernel's stubs). Plugins have no
// network, so every subrequest is a kernel stub call (CRM, HTTP gateway,
// notify, ...). Conservative on purpose: a handler is small glue (SQL, JSON,
// a few stub calls). The 5 minute CALL_LIMIT_MS is wall time and mostly waits
// on stubs, so CPU is far lower. Owner assumption: raise per plugin only on
// request (a later contract minor version).
export const PLUGIN_LIMITS = { cpuMs: 5_000, subRequests: 500 } as const;
