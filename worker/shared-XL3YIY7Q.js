var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __commonJS = (cb, mod) => function __require() {
  try {
    return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
  } catch (e) {
    throw mod = 0, e;
  }
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// worker/kernel/env.ts
var testMode = (env) => env.SPIKE_ROUTES === "1";
var EMBED_PREFIX = "OS_";
var KERNEL_ENV_NAMES = [
  "LOADER",
  "PLUGINS",
  "APPROVAL_QUEUE",
  "TICKETS",
  "PLUGIN_WORKFLOWS",
  "EVENT_DELIVERY",
  "DB",
  "VAULT_KEY",
  "SETUP_TOKEN",
  "PUBLIC_ORIGIN",
  "FORM_CLIENT_GATE",
  "FORM_GATE"
];
var mappedEnvs = /* @__PURE__ */ new WeakMap();
function embeddedKernelEnv(env) {
  const known = mappedEnvs.get(env);
  if (known) return known;
  const from = env;
  const out = {};
  for (const name of KERNEL_ENV_NAMES) {
    const value = from[EMBED_PREFIX + name];
    if (value !== void 0) out[name] = value;
  }
  const mapped = Object.freeze(out);
  mappedEnvs.set(env, mapped);
  return mapped;
}
var plugins = (env, name) => env.PLUGINS.getByName(name);
async function sha256(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
var errorMessage = (err) => err instanceof Error ? err.message : String(err);

// worker/kernel/approvals.ts
import { DurableObject } from "cloudflare:workers";

// contract/v0/manifest.schema.json
var manifest_schema_default = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://github.com/morshedgit/opensignoff/contract/v0/manifest.schema.json",
  title: "opensignoff plugin manifest, contract v0",
  $comment: "Only the keywords listed in contract/v0/jsonschema.ts are allowed in this file; a test fails on any other keyword. Rules that span fields (for example http.read needs allowedHosts) live in contract/v0/validate.ts.",
  type: "object",
  required: ["contractVersion", "name", "displayName", "version", "description", "author", "scopes", "actions"],
  additionalProperties: false,
  properties: {
    $schema: { type: "string" },
    contractVersion: {
      description: 'Contract version this plugin was written against, "<major>.<minor>". A kernel that implements 0.N accepts any 0.M with M <= N.',
      type: "string",
      pattern: "^0\\.(0|[1-9][0-9]*)$"
    },
    name: {
      description: "Plugin id. Lowercase, digits and hyphens. Also the prefix of every event the plugin emits.",
      type: "string",
      pattern: "^[a-z][a-z0-9-]{0,38}[a-z0-9]$"
    },
    displayName: { type: "string", minLength: 1, maxLength: 60 },
    version: {
      description: "Plugin version, semver 2.0 without build metadata.",
      type: "string",
      pattern: "^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\\.[0-9A-Za-z-]+)*)?$"
    },
    description: { type: "string", minLength: 1, maxLength: 280 },
    author: {
      type: "object",
      required: ["name"],
      additionalProperties: false,
      properties: {
        name: { type: "string", minLength: 1, maxLength: 64 },
        url: { type: "string", pattern: "^https://[^\\s]+$", maxLength: 200 }
      }
    },
    scopes: {
      description: "Scope names from contract/v0/scopes.json. Plain strings only: approval behavior is fixed by the scope, not set here.",
      type: "array",
      uniqueItems: true,
      maxItems: 32,
      items: {
        type: "string",
        enum: [
          "crm.contacts.read",
          "crm.contacts.write",
          "crm.timeline.read",
          "crm.timeline.write",
          "crm.deals.read",
          "crm.deals.write",
          "events.emit",
          "events.subscribe",
          "workflows.run",
          "approvals.request",
          "notify.team",
          "notify.contact",
          "http.read",
          "http.write",
          "pages.manage",
          "pages.publish",
          "forms.collect"
        ]
      }
    },
    http: {
      description: "Required when the plugin holds http.read or http.write. Calls go through the kernel gateway, which checks the host and injects credentials.",
      type: "object",
      required: ["allowedHosts"],
      additionalProperties: false,
      properties: {
        allowedHosts: {
          type: "array",
          minItems: 1,
          maxItems: 16,
          uniqueItems: true,
          items: { $ref: "#/$defs/host" }
        },
        credentials: {
          description: "Keys the owner connects at install. The plugin names a credential on a call; it never sees the secret.",
          type: "array",
          maxItems: 8,
          items: {
            type: "object",
            required: ["name", "description", "hosts"],
            additionalProperties: false,
            properties: {
              name: { type: "string", pattern: "^[a-z][a-z0-9-]{0,39}$" },
              description: { type: "string", minLength: 1, maxLength: 200 },
              hosts: { type: "array", minItems: 1, uniqueItems: true, items: { $ref: "#/$defs/host" } }
            }
          }
        }
      }
    },
    events: {
      type: "object",
      additionalProperties: false,
      properties: {
        emits: {
          description: 'Events this plugin announces. Each type starts with "<name>.".',
          type: "array",
          maxItems: 32,
          items: {
            type: "object",
            required: ["type", "description"],
            additionalProperties: false,
            properties: {
              type: { $ref: "#/$defs/eventType" },
              description: { type: "string", minLength: 1, maxLength: 200 },
              payloadSchema: { type: "object" }
            }
          }
        },
        subscribes: {
          description: "Event types this plugin wants delivered to its events handler.",
          type: "array",
          maxItems: 32,
          uniqueItems: true,
          items: { $ref: "#/$defs/eventType" }
        }
      }
    },
    crons: {
      type: "array",
      maxItems: 8,
      items: {
        type: "object",
        required: ["name", "schedule", "description"],
        additionalProperties: false,
        properties: {
          name: { $ref: "#/$defs/identifier" },
          schedule: { description: "Five-field cron expression, UTC, numbers only.", type: "string", minLength: 9, maxLength: 100 },
          description: { type: "string", minLength: 1, maxLength: 200 }
        }
      }
    },
    actions: {
      description: "Every action the plugin offers. The MCP server lists these as tools; ui.json points at them.",
      type: "array",
      maxItems: 64,
      items: {
        type: "object",
        required: ["name", "kind", "description", "inputSchema"],
        additionalProperties: false,
        properties: {
          name: { $ref: "#/$defs/identifier" },
          kind: {
            description: "query: reads only, safe to call any time. command: changes data or asks for something to happen.",
            enum: ["query", "command"]
          },
          title: { type: "string", minLength: 1, maxLength: 60 },
          description: { type: "string", minLength: 1, maxLength: 500 },
          destructive: { description: "Hint for MCP clients that the action removes or overwrites data.", type: "boolean" },
          inputSchema: { description: "JSON Schema for the input, root type object, same keyword subset as this file.", type: "object" }
        }
      }
    },
    workflows: {
      description: "Declared follow-up sequences the kernel runs durably. Started with WORKFLOWS.start.",
      type: "array",
      maxItems: 16,
      items: {
        type: "object",
        required: ["name", "description", "steps"],
        additionalProperties: false,
        properties: {
          name: { $ref: "#/$defs/identifier" },
          description: { type: "string", minLength: 1, maxLength: 200 },
          steps: {
            type: "array",
            minItems: 1,
            maxItems: 32,
            items: {
              oneOf: [
                {
                  type: "object",
                  required: ["sleep"],
                  additionalProperties: false,
                  properties: {
                    sleep: {
                      description: 'How long to wait, for example "24 hours" or "18 days".',
                      type: "string",
                      pattern: "^[1-9][0-9]{0,3} (second|minute|hour|day|week)s?$"
                    }
                  }
                },
                {
                  type: "object",
                  required: ["call"],
                  additionalProperties: false,
                  properties: {
                    call: { description: "Name of one of this plugin's command actions. It receives the workflow input.", $ref: "#/$defs/identifier" }
                  }
                }
              ]
            }
          }
        }
      }
    },
    public: {
      description: "Contract 0.2. What the plugin offers on the business's public website. Page HTML is runtime data passed to PAGES, not part of the bundle; only forms are declared here.",
      type: "object",
      required: ["forms"],
      additionalProperties: false,
      properties: {
        forms: {
          description: 'Forms the kernel renders where a published page places <os-form ref="<id>">. Needs the scope forms.collect. The kernel writes the form markup, the honeypot and the consent checkbox; the plugin never writes form HTML.',
          type: "array",
          minItems: 1,
          maxItems: 16,
          items: { $ref: "#/$defs/publicForm" }
        }
      }
    }
  },
  $defs: {
    publicForm: {
      type: "object",
      required: ["id", "title", "submitLabel", "fields"],
      additionalProperties: false,
      properties: {
        id: { description: "Form id, unique in the manifest. Lowercase letters, digits and hyphens, at most 40 characters. Posts go to /_os/f/<plugin>/<id>.", type: "string", pattern: "^[a-z][a-z0-9-]{0,39}$" },
        title: { type: "string", minLength: 1, maxLength: 80 },
        submitLabel: { type: "string", minLength: 1, maxLength: 80 },
        fields: {
          type: "array",
          minItems: 1,
          maxItems: 20,
          items: {
            type: "object",
            required: ["name", "type", "label"],
            additionalProperties: false,
            properties: {
              name: { description: "Posted field name. Lowercase letters, digits and underscores; not starting with _os_ or utm_, which the kernel uses.", type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" },
              type: { enum: ["text", "email", "tel", "textarea", "select", "checkbox"] },
              label: { type: "string", minLength: 1, maxLength: 200 },
              required: { type: "boolean" },
              maxLength: { description: "Longest accepted value in characters. Default 200.", type: "integer", minimum: 1, maximum: 5e3 },
              contactField: { description: "The contact field this value fills. Each at most once per form.", enum: ["name", "email", "phone"] },
              options: {
                description: "Only on select fields, which need them.",
                type: "array",
                minItems: 1,
                maxItems: 50,
                uniqueItems: true,
                items: { type: "string", minLength: 1, maxLength: 80 }
              }
            }
          }
        },
        tags: { description: "Added to the contact on every submission.", type: "array", maxItems: 20, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 40 } },
        consent: {
          description: "An unticked checkbox with exactly this text; ticking it stores a consent record.",
          type: "object",
          required: ["purpose", "text"],
          additionalProperties: false,
          properties: {
            purpose: { enum: ["marketing"] },
            text: { type: "string", minLength: 1, maxLength: 500 }
          }
        },
        event: { description: 'Emitted by the kernel on each submission. Starts with "<name>." and is listed in events.emits.', $ref: "#/$defs/eventType" },
        thanksPath: { description: "Path of the published page a visitor is sent to after a submission. Page path rules (docs/public.md section 6).", type: "string", maxLength: 100 }
      }
    },
    identifier: { type: "string", pattern: "^[a-z][a-zA-Z0-9]{0,47}$" },
    eventType: { type: "string", pattern: "^[a-z][a-z0-9-]*(\\.[a-z][a-z0-9_]*)+$", maxLength: 100 },
    host: {
      description: 'Bare hostname, optionally starting with "*." to include subdomains. No scheme, port, path or IP address.',
      type: "string",
      maxLength: 253,
      pattern: "^(\\*\\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$"
    }
  }
};

// contract/v0/ui.schema.json
var ui_schema_default = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://github.com/morshedgit/opensignoff/contract/v0/ui.schema.json",
  title: "opensignoff plugin UI, contract v0",
  $comment: "Declarative UI that the shell renders with its own components. Plugins ship no HTML, CSS or client script. Data comes from the plugin's query actions; buttons and forms call its command actions. Cross-file checks (the action exists and has the right kind) live in contract/v0/validate.ts.",
  type: "object",
  required: ["contractVersion", "pages"],
  additionalProperties: false,
  properties: {
    $schema: { type: "string" },
    contractVersion: { type: "string", pattern: "^0\\.(0|[1-9][0-9]*)$" },
    pages: {
      type: "array",
      maxItems: 16,
      items: {
        type: "object",
        required: ["id", "title", "components"],
        additionalProperties: false,
        properties: {
          id: { $ref: "#/$defs/id" },
          title: { $ref: "#/$defs/label" },
          components: {
            type: "array",
            minItems: 1,
            maxItems: 32,
            items: {
              oneOf: [
                { $ref: "#/$defs/Form" },
                { $ref: "#/$defs/DataTable" },
                { $ref: "#/$defs/Kanban" },
                { $ref: "#/$defs/StatCard" },
                { $ref: "#/$defs/ApprovalCard" }
              ]
            }
          }
        }
      }
    }
  },
  $defs: {
    id: { type: "string", pattern: "^[a-z][a-z0-9-]{0,39}$" },
    label: { type: "string", minLength: 1, maxLength: 80 },
    actionRef: { description: "Name of an action in manifest.json.", type: "string", pattern: "^[a-z][a-zA-Z0-9]{0,47}$" },
    fieldRef: { description: "Key in each row returned by the source action.", type: "string", pattern: "^[a-zA-Z_][a-zA-Z0-9_]{0,63}$" },
    format: { enum: ["text", "number", "currency", "date", "datetime", "badge"] },
    Form: {
      type: "object",
      required: ["type", "id", "action", "fields"],
      additionalProperties: false,
      properties: {
        type: { const: "Form" },
        id: { $ref: "#/$defs/id" },
        title: { $ref: "#/$defs/label" },
        action: { description: "Command action that receives the submitted values as its input.", $ref: "#/$defs/actionRef" },
        submitLabel: { $ref: "#/$defs/label" },
        fields: {
          type: "array",
          minItems: 1,
          maxItems: 40,
          items: {
            type: "object",
            required: ["name", "label", "input"],
            additionalProperties: false,
            properties: {
              name: { description: "Property name in the action's inputSchema.", $ref: "#/$defs/fieldRef" },
              label: { $ref: "#/$defs/label" },
              input: { enum: ["text", "textarea", "email", "phone", "number", "date", "select", "checkbox"] },
              required: { type: "boolean" },
              placeholder: { type: "string", maxLength: 80 },
              options: {
                description: "Required for input select, not allowed otherwise.",
                type: "array",
                minItems: 1,
                maxItems: 50,
                items: {
                  type: "object",
                  required: ["value", "label"],
                  additionalProperties: false,
                  properties: {
                    value: { type: "string", maxLength: 80 },
                    label: { $ref: "#/$defs/label" }
                  }
                }
              }
            }
          }
        }
      }
    },
    DataTable: {
      type: "object",
      required: ["type", "id", "source", "columns"],
      additionalProperties: false,
      properties: {
        type: { const: "DataTable" },
        id: { $ref: "#/$defs/id" },
        title: { $ref: "#/$defs/label" },
        source: { description: "Query action that returns { rows: object[] }.", $ref: "#/$defs/actionRef" },
        pageSize: { type: "integer", minimum: 5, maximum: 100 },
        columns: {
          type: "array",
          minItems: 1,
          maxItems: 12,
          items: {
            type: "object",
            required: ["field", "label"],
            additionalProperties: false,
            properties: {
              field: { $ref: "#/$defs/fieldRef" },
              label: { $ref: "#/$defs/label" },
              format: { $ref: "#/$defs/format" }
            }
          }
        }
      }
    },
    Kanban: {
      type: "object",
      required: ["type", "id", "source", "groupBy", "lanes", "card"],
      additionalProperties: false,
      properties: {
        type: { const: "Kanban" },
        id: { $ref: "#/$defs/id" },
        title: { $ref: "#/$defs/label" },
        source: { description: "Query action that returns { rows: object[] }.", $ref: "#/$defs/actionRef" },
        groupBy: { $ref: "#/$defs/fieldRef" },
        lanes: {
          type: "array",
          minItems: 1,
          maxItems: 12,
          items: {
            type: "object",
            required: ["value", "label"],
            additionalProperties: false,
            properties: {
              value: { type: "string", maxLength: 80 },
              label: { $ref: "#/$defs/label" }
            }
          }
        },
        card: {
          type: "object",
          required: ["title"],
          additionalProperties: false,
          properties: {
            title: { $ref: "#/$defs/fieldRef" },
            subtitle: { $ref: "#/$defs/fieldRef" }
          }
        },
        move: { description: "Command action called with { id, to } when a card is dragged to another lane.", $ref: "#/$defs/actionRef" }
      }
    },
    StatCard: {
      type: "object",
      required: ["type", "id", "label", "source", "field"],
      additionalProperties: false,
      properties: {
        type: { const: "StatCard" },
        id: { $ref: "#/$defs/id" },
        label: { $ref: "#/$defs/label" },
        source: { description: "Query action that returns one object.", $ref: "#/$defs/actionRef" },
        field: { $ref: "#/$defs/fieldRef" },
        format: { $ref: "#/$defs/format" }
      }
    },
    ApprovalCard: {
      description: "Lists the approval requests this plugin created and their status. Approvers see the full request content, not a summary.",
      type: "object",
      required: ["type", "id"],
      additionalProperties: false,
      properties: {
        type: { const: "ApprovalCard" },
        id: { $ref: "#/$defs/id" },
        title: { $ref: "#/$defs/label" },
        status: { enum: ["pending", "approved", "rejected", "changes_requested", "expired", "all"] }
      }
    }
  }
};

// contract/v0/scopes.json
var scopes_default = {
  $comment: "opensignoff plugin contract v0: the scope list. `consent` is the exact text the install consent screen shows; docs/contract.md repeats it and a test keeps the two in sync. `requiresApproval` belongs to the scope, not the plugin: a manifest can only list scope names, so a plugin cannot turn approval off. `effect` send, spend, publish or install always means requiresApproval true.",
  contractVersion: "0.2",
  reservedNames: ["core", "crm", "events", "workflows", "approvals", "notify", "http", "kernel", "opensignoff"],
  coreEvents: [
    { type: "crm.contact.created", requires: "crm.contacts.read", description: "A contact was added." },
    { type: "crm.contact.updated", requires: "crm.contacts.read", description: "A contact's details changed." },
    { type: "crm.timeline.appended", requires: "crm.timeline.read", description: "An entry was added to a contact's history." },
    { type: "crm.deal.created", requires: "crm.deals.read", description: "A deal or order was created." },
    { type: "crm.deal.updated", requires: "crm.deals.read", description: "A deal or order changed stage or amount." }
  ],
  scopes: [
    {
      name: "crm.contacts.read",
      binding: "CRM",
      methods: ["getContact", "findContacts"],
      implies: [],
      effect: "read",
      requiresApproval: false,
      title: "Read contacts",
      consent: "See the names, emails, phone numbers and notes of the people in your contact list."
    },
    {
      name: "crm.contacts.write",
      binding: "CRM",
      methods: ["upsertContact"],
      implies: ["crm.contacts.read"],
      effect: "write",
      requiresApproval: false,
      title: "Add and update contacts",
      consent: "Add new people to your contact list and change details of existing contacts. It cannot delete contacts. Includes reading contacts."
    },
    {
      name: "crm.timeline.read",
      binding: "CRM",
      methods: ["getHistory"],
      implies: [],
      effect: "read",
      requiresApproval: false,
      title: "Read contact history",
      consent: "See the activity history of your contacts, such as visits, messages and notes recorded by any module."
    },
    {
      name: "crm.timeline.write",
      binding: "CRM",
      methods: ["appendHistory"],
      implies: [],
      effect: "write",
      requiresApproval: false,
      title: "Add to contact history",
      consent: "Add new entries to a contact's activity history. Entries are marked with this plugin's name and cannot be edited or removed by it later."
    },
    {
      name: "crm.deals.read",
      binding: "CRM",
      methods: ["getDeal", "findDeals"],
      implies: [],
      effect: "read",
      requiresApproval: false,
      title: "Read deals and orders",
      consent: "See your deals and orders, including their amounts, stages and the contacts they belong to."
    },
    {
      name: "crm.deals.write",
      binding: "CRM",
      methods: ["upsertDeal"],
      implies: ["crm.deals.read"],
      effect: "write",
      requiresApproval: false,
      title: "Create and update deals and orders",
      consent: "Create deals and orders and change their stage or amount. It cannot charge anyone or delete deals. Includes reading deals."
    },
    {
      name: "events.emit",
      binding: "EVENTS",
      methods: ["emit"],
      implies: [],
      effect: "write",
      requiresApproval: false,
      title: "Announce its own events",
      consent: 'Announce the events listed in its manifest (for example "a walk-in checked in") so that your workflows and other plugins can react to them.'
    },
    {
      name: "events.subscribe",
      binding: null,
      methods: [],
      implies: [],
      effect: "read",
      requiresApproval: false,
      title: "React to events",
      consent: "Be told when the events listed in its manifest happen, and receive the details that come with each event. Events from other plugins can include anything those plugins hold, such as contact names and phone numbers."
    },
    {
      name: "workflows.run",
      binding: "WORKFLOWS",
      methods: ["start", "get", "cancel"],
      implies: [],
      effect: "write",
      requiresApproval: false,
      title: "Run its own scheduled follow-ups",
      consent: "Start, check and cancel the follow-up workflows listed in its manifest, such as waiting a day and then running one of its own actions. Each step that sends a message still waits for your approval."
    },
    {
      name: "approvals.request",
      binding: "APPROVALS",
      methods: ["request", "get", "list"],
      implies: [],
      effect: "write",
      requiresApproval: false,
      title: "Ask for your sign-off",
      consent: "Put items in your approval queue and see whether they were approved, rejected or sent back with changes. It cannot approve anything itself."
    },
    {
      name: "notify.team",
      binding: "NOTIFY",
      methods: ["team"],
      implies: [],
      effect: "write",
      requiresApproval: false,
      title: "Notify your team",
      consent: "Send notifications to you and your staff inside opensignoff. It cannot contact your customers with this permission."
    },
    {
      name: "notify.contact",
      binding: "NOTIFY",
      methods: ["contact"],
      implies: [],
      effect: "send",
      requiresApproval: true,
      title: "Message your contacts (with your approval)",
      consent: "Prepare emails or text messages to your contacts. Nothing is sent until you approve it in your approval queue."
    },
    {
      name: "http.read",
      binding: "HTTP",
      methods: ["get"],
      implies: [],
      effect: "read",
      requiresApproval: false,
      title: "Read from listed websites",
      consent: "Fetch information from the websites listed below, using keys you connect. It can include details in its requests to those websites, so only allow websites you trust. It cannot reach any other website."
    },
    {
      name: "http.write",
      binding: "HTTP",
      methods: ["send"],
      implies: [],
      effect: "send",
      requiresApproval: true,
      title: "Send to listed websites (with your approval)",
      consent: "Prepare changes on the websites listed below, such as posting, booking or paying, using keys you connect. Nothing is sent until you approve it in your approval queue."
    },
    {
      name: "pages.manage",
      binding: "PAGES",
      methods: ["check", "list", "unpublish"],
      implies: [],
      effect: "write",
      requiresApproval: false,
      title: "Check and take down its own web pages",
      consent: "Check draft web pages, list the pages it has published on your website, and take its own pages down at once. It cannot publish anything with this permission."
    },
    {
      name: "pages.publish",
      binding: "PAGES",
      methods: ["requestPublish"],
      implies: ["pages.manage"],
      effect: "publish",
      requiresApproval: true,
      title: "Publish web pages (with your approval)",
      consent: "Prepare web pages to be shown to the public on your website. Nothing is published until you approve it in your approval queue, where you see the page itself. Includes checking, listing and taking down its own pages."
    },
    {
      name: "forms.collect",
      binding: null,
      methods: [],
      implies: [],
      effect: "write",
      requiresApproval: false,
      title: "Collect details through forms on your pages",
      consent: "Collect the details listed below from visitors through forms on your published pages. Each submission adds a new contact or fills in missing details of an existing one, without asking you first. Messages to those people still wait for your approval."
    }
  ]
};

// contract/v0/jsonschema.ts
var ANNOTATIONS = /* @__PURE__ */ new Set(["$schema", "$id", "$comment", "title", "description", "examples", "default"]);
var SUPPORTED_KEYWORDS = /* @__PURE__ */ new Set([
  "$defs",
  "$ref",
  "type",
  "enum",
  "const",
  "properties",
  "required",
  "additionalProperties",
  "minProperties",
  "maxProperties",
  "items",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "oneOf"
]);
var MAX_DEPTH = 64;
function deeperThan(value, max) {
  const stack = [[value, 0]];
  while (stack.length > 0) {
    const [v, d] = stack.pop();
    if (typeof v !== "object" || v === null) continue;
    if (d >= max) return true;
    for (const child of Array.isArray(v) ? v : Object.values(v)) stack.push([child, d + 1]);
  }
  return false;
}
var TYPES = /* @__PURE__ */ new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
var isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
var pointer = (base, token) => `${base}/${String(token).replace(/~/g, "~0").replace(/\//g, "~1")}`;
function typeOf(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}
function matchesType(v, t) {
  const actual = typeOf(v);
  return actual === t || t === "number" && actual === "integer";
}
function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  if (isObject(a) && isObject(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}
function unsupportedKeywords(schema, options = {}) {
  const allowRefs = !options.pluginSchema;
  const out = scan(schema, "", allowRefs, 0);
  if (allowRefs && isObject(schema)) {
    const defs = isObject(schema.$defs) ? schema.$defs : {};
    for (const ref of collectRefs(schema)) {
      if (!Object.hasOwn(defs, ref.slice("#/$defs/".length))) out.push(`${ref}: unresolved reference`);
    }
  }
  return out;
}
function collectRefs(node) {
  if (Array.isArray(node)) return node.flatMap(collectRefs);
  if (!isObject(node)) return [];
  return Object.entries(node).flatMap(([k, v]) => k === "$ref" && typeof v === "string" && v.startsWith("#/$defs/") ? [v] : collectRefs(v));
}
function scan(schema, at, allowRefs, depth) {
  if (depth > MAX_DEPTH) return [`${at}: schema nests deeper than ${MAX_DEPTH} levels`];
  if (typeof schema === "boolean") return [];
  if (!isObject(schema)) return [`${at || "/"}: schema must be an object or boolean`];
  const out = [];
  for (const [key, value] of Object.entries(schema)) {
    const here = pointer(at, key);
    if (ANNOTATIONS.has(key)) continue;
    if (!SUPPORTED_KEYWORDS.has(key) || !allowRefs && (key === "$ref" || key === "$defs" || key === "pattern")) {
      out.push(`${here}: unsupported keyword "${key}"`);
      continue;
    }
    switch (key) {
      case "$defs":
      case "properties":
        if (!isObject(value)) out.push(`${here}: must be an object`);
        else for (const [k, sub] of Object.entries(value)) out.push(...scan(sub, pointer(here, k), allowRefs, depth + 1));
        break;
      case "items":
      case "additionalProperties":
        out.push(...scan(value, here, allowRefs, depth + 1));
        break;
      case "oneOf":
        if (!Array.isArray(value) || value.length === 0) out.push(`${here}: must be a non-empty array`);
        else value.forEach((sub, i) => out.push(...scan(sub, pointer(here, i), allowRefs, depth + 1)));
        break;
      case "$ref":
        if (typeof value !== "string" || !/^#\/\$defs\/[A-Za-z0-9_-]+$/.test(value)) out.push(`${here}: only local "#/$defs/<name>" references are supported`);
        break;
      case "type":
        if (!(typeof value === "string" && TYPES.has(value))) out.push(`${here}: must be one type name (type arrays are not supported)`);
        break;
      case "enum":
        if (!Array.isArray(value) || value.length === 0) out.push(`${here}: must be a non-empty array`);
        break;
      case "required":
        if (!Array.isArray(value) || !value.every((x) => typeof x === "string")) out.push(`${here}: must be an array of strings`);
        break;
      case "pattern":
        if (typeof value !== "string") out.push(`${here}: must be a string`);
        else {
          try {
            new RegExp(value, "u");
          } catch {
            out.push(`${here}: invalid regular expression`);
          }
        }
        break;
      case "uniqueItems":
        if (typeof value !== "boolean") out.push(`${here}: must be a boolean`);
        break;
      case "const":
        break;
      default:
        if (typeof value !== "number") out.push(`${here}: must be a number`);
    }
  }
  return out;
}
function validateSchema(schema, instance, root = schema) {
  const errors = [];
  if (deeperThan(instance, MAX_DEPTH)) return [{ keyword: "depth", path: "", message: `value nests deeper than ${MAX_DEPTH} levels` }];
  if (deeperThan(schema, MAX_DEPTH)) return [{ keyword: "depth", path: "", message: `schema nests deeper than ${MAX_DEPTH} levels` }];
  check(schema, instance, "", root, errors);
  return errors;
}
function resolve(ref, root) {
  const name = ref.slice("#/$defs/".length);
  const defs = isObject(root) && isObject(root.$defs) ? root.$defs : {};
  const target = Object.hasOwn(defs, name) ? defs[name] : void 0;
  if (target === void 0) throw new Error(`unresolved $ref ${ref}`);
  return target;
}
function check(schema, v, path, root, errors) {
  if (schema === true) return;
  if (schema === false) {
    errors.push({ keyword: "false", path, message: "no value is allowed here" });
    return;
  }
  const s = schema;
  const fail = (keyword, message, at = path) => errors.push({ keyword, path: at, message });
  if (typeof s.$ref === "string") check(resolve(s.$ref, root), v, path, root, errors);
  if (typeof s.type === "string" && !matchesType(v, s.type)) {
    fail("type", `must be ${s.type}, got ${typeOf(v)}`);
    return;
  }
  if (Array.isArray(s.enum) && !s.enum.some((e) => deepEqual(e, v))) fail("enum", `must be one of ${s.enum.map((e) => JSON.stringify(e)).join(", ")}`);
  if (Object.hasOwn(s, "const") && !deepEqual(s.const, v)) fail("const", `must be ${JSON.stringify(s.const)}`);
  if (typeof v === "string") {
    const length = [...v].length;
    if (typeof s.minLength === "number" && length < s.minLength) fail("minLength", `must be at least ${s.minLength} characters`);
    if (typeof s.maxLength === "number" && length > s.maxLength) fail("maxLength", `must be at most ${s.maxLength} characters`);
    if (typeof s.pattern === "string" && !new RegExp(s.pattern, "u").test(v)) fail("pattern", `must match ${s.pattern}`);
  }
  if (typeof v === "number") {
    if (typeof s.minimum === "number" && v < s.minimum) fail("minimum", `must be >= ${s.minimum}`);
    if (typeof s.maximum === "number" && v > s.maximum) fail("maximum", `must be <= ${s.maximum}`);
  }
  if (Array.isArray(v)) {
    if (typeof s.minItems === "number" && v.length < s.minItems) fail("minItems", `must have at least ${s.minItems} items`);
    if (typeof s.maxItems === "number" && v.length > s.maxItems) fail("maxItems", `must have at most ${s.maxItems} items`);
    if (s.uniqueItems === true) {
      v.forEach((x, i) => {
        if (v.findIndex((y) => deepEqual(x, y)) !== i) fail("uniqueItems", "duplicate item", pointer(path, i));
      });
    }
    if (s.items !== void 0) v.forEach((x, i) => check(s.items, x, pointer(path, i), root, errors));
  }
  if (isObject(v)) {
    const keys2 = Object.keys(v);
    if (typeof s.minProperties === "number" && keys2.length < s.minProperties) fail("minProperties", `must have at least ${s.minProperties} properties`);
    if (typeof s.maxProperties === "number" && keys2.length > s.maxProperties) fail("maxProperties", `must have at most ${s.maxProperties} properties`);
    if (Array.isArray(s.required)) {
      for (const k of s.required) if (!Object.hasOwn(v, k)) fail("required", `missing required property "${k}"`);
    }
    const props = isObject(s.properties) ? s.properties : {};
    for (const k of keys2) {
      if (Object.hasOwn(props, k)) check(props[k], v[k], pointer(path, k), root, errors);
      else if (s.additionalProperties !== void 0) {
        if (s.additionalProperties === false) fail("additionalProperties", `property "${k}" is not allowed`, pointer(path, k));
        else check(s.additionalProperties, v[k], pointer(path, k), root, errors);
      }
    }
  }
  if (Array.isArray(s.oneOf)) checkOneOf(s.oneOf, v, path, root, errors);
}
function checkOneOf(branches, v, path, root, errors) {
  const resolved = branches.map((b) => isObject(b) && typeof b.$ref === "string" ? resolve(b.$ref, root) : b);
  const discriminator = (b) => isObject(b) && isObject(b.properties) && isObject(b.properties.type) ? b.properties.type.const : void 0;
  if (isObject(v) && typeof v.type === "string" && resolved.every((b) => typeof discriminator(b) === "string")) {
    const named = resolved.find((b) => discriminator(b) === v.type);
    if (!named) {
      errors.push({ keyword: "oneOf", path: pointer(path, "type"), message: `unknown component type "${v.type}"; expected one of ${resolved.map(discriminator).join(", ")}` });
      return;
    }
    check(named, v, path, root, errors);
    return;
  }
  const results = resolved.map((b) => validateSchema(b, v, root));
  const passing = results.filter((r) => r.length === 0).length;
  if (passing === 1) return;
  if (passing === 0) {
    const best = results.reduce((a, b) => b.length < a.length ? b : a);
    errors.push({ keyword: "oneOf", path, message: `matches none of the allowed shapes; closest: ${best.map((e) => `${e.path || "/"} ${e.message}`).join("; ")}` });
  } else {
    errors.push({ keyword: "oneOf", path, message: "matches more than one allowed shape" });
  }
}

// contract/v0/validate.ts
var CONTRACT_VERSION = "0.2";
var CONTRACT_TYPES_MODULE = "@opensignoff/contract/v0";
var MAX_BUNDLE_BYTES = 1024 * 1024;
var SCOPES = scopes_default.scopes;
var SCOPE_BY_NAME = new Map(SCOPES.map((s) => [s.name, s]));
var CORE_EVENTS = scopes_default.coreEvents;
var RESERVED_NAMES = scopes_default.reservedNames;
var FORM_FIELD_DEFAULT_MAX_LENGTH = 200;
var FORM_MAX_TOTAL_LENGTH = 6e3;
var RESERVED_FIELD_PREFIXES = ["_os_", "utm_"];
function effectiveScopes(declared) {
  const out = /* @__PURE__ */ new Set();
  const visit = (name) => {
    if (out.has(name)) return;
    out.add(name);
    for (const implied of SCOPE_BY_NAME.get(name)?.implies ?? []) visit(implied);
  };
  declared.forEach(visit);
  return [...out].sort();
}
function bindingsFor(declared) {
  const out = {};
  for (const name of effectiveScopes(declared)) {
    const scope = SCOPE_BY_NAME.get(name);
    if (!scope?.binding) continue;
    out[scope.binding] = [.../* @__PURE__ */ new Set([...out[scope.binding] ?? [], ...scope.methods])].sort();
  }
  return out;
}
var APPROVAL_SOURCES = () => SCOPES.filter((s) => s.requiresApproval || s.name === "approvals.request").map((s) => s.name);
var MIGRATION_FILE = /^migrations\/(\d{4})_[a-z0-9_]{1,60}\.sql$/;
function validateBundle(files) {
  const errors = [];
  const add = (code, file, path, message) => errors.push({ code, file, path, message });
  let bytes = 0;
  for (const [file, text] of Object.entries(files)) {
    bytes += new TextEncoder().encode(text).length;
    const base = file.split("/").pop() ?? file;
    if (file.startsWith("/") || file.includes("\\") || file.split("/").some((p) => p === ".." || p === "." || p === "")) {
      add("bundle.path", file, "", "paths must be relative POSIX paths inside the bundle");
    } else if (base === "package.json" || base === "package-lock.json" || file.startsWith("node_modules/")) {
      add("bundle.package-json", file, "", "plugins cannot declare npm dependencies in contract v0; the build would fetch them from the npm registry. Use core stubs instead.");
    } else if (base === "schema.sql") {
      add("bundle.schema-sql", file, "", "contract v0 has no schema.sql; put each schema change in a new migrations/NNNN_name.sql file");
    } else if (file.startsWith("migrations/")) {
      if (!MIGRATION_FILE.test(file)) add("migrations.name", file, "", "migration files are named migrations/NNNN_lowercase_name.sql, for example migrations/0001_init.sql");
    } else if (!["manifest.json", "ui.json", "worker.ts"].includes(file)) {
      add("bundle.unknown-file", file, "", "a v0 bundle holds only manifest.json, ui.json, worker.ts and migrations/NNNN_name.sql");
    }
  }
  if (bytes > MAX_BUNDLE_BYTES) add("bundle.too-large", "", "", `bundle is ${bytes} bytes; the limit is ${MAX_BUNDLE_BYTES}`);
  for (const required of ["manifest.json", "ui.json", "worker.ts"]) {
    if (typeof files[required] !== "string") add("bundle.missing-file", required, "", `${required} is required`);
  }
  const manifest = parseJson(files["manifest.json"], "manifest.json", errors);
  let manifestOk = false;
  if (manifest !== void 0) {
    const schemaErrors = validateSchema(manifest_schema_default, manifest);
    for (const e of schemaErrors) add(`schema.${e.keyword}`, "manifest.json", e.path, e.message);
    manifestOk = schemaErrors.length === 0;
    if (manifestOk) checkManifest(manifest, add);
  }
  const ui = parseJson(files["ui.json"], "ui.json", errors);
  if (ui !== void 0) {
    const schemaErrors = validateSchema(ui_schema_default, ui);
    for (const e of schemaErrors) add(`schema.${e.keyword}`, "ui.json", e.path, e.message);
    if (schemaErrors.length === 0 && manifestOk) checkUi(ui, manifest, add);
  }
  checkMigrations(files, add);
  if (typeof files["worker.ts"] === "string") checkWorker(files["worker.ts"], add);
  return { ok: errors.length === 0, errors, manifest: manifestOk ? manifest : void 0 };
}
function parseJson(text, file, errors) {
  if (typeof text !== "string") return void 0;
  try {
    return JSON.parse(text);
  } catch (err) {
    errors.push({ code: "json.parse", file, path: "", message: err instanceof Error ? err.message : String(err) });
    return void 0;
  }
}
function checkManifest(m, add) {
  const F = "manifest.json";
  if (!versionSupported(m.contractVersion)) {
    add("manifest.contract-version", F, "/contractVersion", `contract ${m.contractVersion} is newer than this kernel supports (${CONTRACT_VERSION})`);
  }
  const scopes = new Set(effectiveScopes(m.scopes));
  const needScope = (scope, path, what) => {
    if (!scopes.has(scope)) add("manifest.scope-missing", F, path, `${what} requires the scope "${scope}"`);
  };
  const holdsHttp = scopes.has("http.read") || scopes.has("http.write");
  if (holdsHttp && !m.http) add("manifest.http-hosts-required", F, "/http", "http.read and http.write need http.allowedHosts");
  if (!holdsHttp && m.http) add("manifest.http-without-scope", F, "/http", "http is declared but the plugin holds neither http.read nor http.write");
  for (const [i, cred] of (m.http?.credentials ?? []).entries()) {
    for (const [j, host] of cred.hosts.entries()) {
      if (!m.http.allowedHosts.some((allowed) => hostCovers(allowed, host))) {
        add("manifest.credential-host", F, `/http/credentials/${i}/hosts/${j}`, `credential host ${host} is not in http.allowedHosts`);
      }
    }
  }
  for (const [i, e] of (m.events?.emits ?? []).entries()) {
    if (!e.type.startsWith(`${m.name}.`)) add("manifest.event-prefix", F, `/events/emits/${i}/type`, `emitted event types start with "${m.name}."`);
    if (e.payloadSchema) checkPluginSchema(e.payloadSchema, `/events/emits/${i}/payloadSchema`, add);
  }
  if ((m.events?.emits ?? []).length > 0) needScope("events.emit", "/events/emits", "events.emits");
  if ((m.events?.subscribes ?? []).length > 0) needScope("events.subscribe", "/events/subscribes", "events.subscribes");
  (m.events?.subscribes ?? []).forEach((type, i) => {
    const area = type.split(".")[0];
    if (!RESERVED_NAMES.includes(area)) return;
    const core = CORE_EVENTS.find((e) => e.type === type);
    if (!core) add("manifest.event-unknown", F, `/events/subscribes/${i}`, `"${type}" is not a core event; core events are ${CORE_EVENTS.map((e) => e.type).join(", ")}`);
    else needScope(core.requires, `/events/subscribes/${i}`, `subscribing to ${type}`);
  });
  if (RESERVED_NAMES.includes(m.name)) add("manifest.name-reserved", F, "/name", `"${m.name}" is reserved for the kernel`);
  if ((m.workflows ?? []).length > 0) needScope("workflows.run", "/workflows", "workflows");
  const unique = (list, path, key) => {
    const seen = /* @__PURE__ */ new Set();
    (list ?? []).forEach((item, i) => {
      const v = item[key];
      if (seen.has(v)) add("manifest.duplicate-name", F, `${path}/${i}/${key}`, `"${v}" is declared twice`);
      seen.add(v);
    });
  };
  unique(m.actions, "/actions", "name");
  unique(m.crons, "/crons", "name");
  unique(m.workflows, "/workflows", "name");
  unique(m.events?.emits, "/events/emits", "type");
  m.actions.forEach((a, i) => checkPluginSchema(a.inputSchema, `/actions/${i}/inputSchema`, add, true));
  (m.crons ?? []).forEach((c, i) => {
    const problem2 = cronProblem(c.schedule);
    if (problem2) add("manifest.cron-schedule", F, `/crons/${i}/schedule`, problem2);
  });
  const actions = new Map(m.actions.map((a) => [a.name, a]));
  (m.workflows ?? []).forEach(
    (w, i) => w.steps.forEach((step, j) => {
      if (!("call" in step)) return;
      const target = actions.get(step.call);
      if (!target) add("manifest.workflow-call", F, `/workflows/${i}/steps/${j}/call`, `no action named "${step.call}"`);
      else if (target.kind !== "command") add("manifest.workflow-call", F, `/workflows/${i}/steps/${j}/call`, `"${step.call}" is a query; workflow steps call command actions`);
    })
  );
  if (m.public) checkForms(m, scopes, add);
  if (minorOf(m.contractVersion) < 2) {
    const why = (what) => `${what} is new in contract 0.2; set "contractVersion": "0.2" in manifest.json and ui.json`;
    if (m.public) add("manifest.contract-feature", F, "/public", why("public"));
    m.scopes.forEach((s, i) => {
      if (SCOPES_SINCE_0_2.includes(s)) add("manifest.contract-feature", F, `/scopes/${i}`, why(`the scope ${s}`));
    });
  }
}
var SCOPES_SINCE_0_2 = ["pages.manage", "pages.publish", "forms.collect"];
var minorOf = (v) => Number(v.split(".")[1]);
var CONTACT_FIELD_TYPE = { name: "text", email: "email", phone: "tel" };
var CONTACT_FIELD_MAX_LENGTH = { name: 200, email: 254, phone: 40 };
function formFieldMaxLength(field) {
  if (field.maxLength !== void 0) return field.maxLength;
  const cap = field.contactField ? CONTACT_FIELD_MAX_LENGTH[field.contactField] : void 0;
  return cap === void 0 ? FORM_FIELD_DEFAULT_MAX_LENGTH : Math.min(cap, FORM_FIELD_DEFAULT_MAX_LENGTH);
}
function checkForms(m, scopes, add) {
  const F = "manifest.json";
  const forms = m.public?.forms ?? [];
  if (!scopes.has("forms.collect")) add("manifest.scope-missing", F, "/public/forms", 'public.forms requires the scope "forms.collect"');
  const emits = new Set((m.events?.emits ?? []).map((e) => e.type));
  const ids = /* @__PURE__ */ new Set();
  forms.forEach((form, i) => {
    const at = `/public/forms/${i}`;
    if (ids.has(form.id)) add("manifest.duplicate-name", F, `${at}/id`, `form "${form.id}" is declared twice`);
    ids.add(form.id);
    const names = /* @__PURE__ */ new Set();
    const mapped = /* @__PURE__ */ new Set();
    let total = 0;
    form.fields.forEach((field, j) => {
      const fat = `${at}/fields/${j}`;
      if (names.has(field.name)) add("manifest.duplicate-name", F, `${fat}/name`, `field "${field.name}" is declared twice in form ${form.id}`);
      names.add(field.name);
      const prefix = RESERVED_FIELD_PREFIXES.find((p) => field.name.startsWith(p));
      if (prefix) add("manifest.form-field-name", F, `${fat}/name`, `field names starting with ${prefix} are the kernel's own form fields`);
      if (field.type === "select" && !field.options) add("manifest.form-options", F, fat, "a select field needs options");
      if (field.type !== "select" && field.options) add("manifest.form-options", F, `${fat}/options`, "options are only for select fields");
      if (field.contactField) {
        if (field.type !== CONTACT_FIELD_TYPE[field.contactField]) {
          add("manifest.form-contact-field", F, `${fat}/contactField`, `contactField "${field.contactField}" goes on a field of type "${CONTACT_FIELD_TYPE[field.contactField]}", not "${field.type}"`);
        }
        const cap = CONTACT_FIELD_MAX_LENGTH[field.contactField];
        if (field.maxLength !== void 0 && field.maxLength > cap) {
          add("manifest.form-length", F, `${fat}/maxLength`, `a field that fills the contact's ${field.contactField} accepts at most ${cap} characters, the contact list's own limit`);
        }
        if (mapped.has(field.contactField)) add("manifest.form-contact-field", F, `${fat}/contactField`, `contactField "${field.contactField}" is used twice in form ${form.id}`);
        mapped.add(field.contactField);
      }
      total += formFieldMaxLength(field);
    });
    if (!mapped.has("email") && !mapped.has("phone")) {
      add("manifest.form-contact-field", F, `${at}/fields`, `form ${form.id} needs a field with contactField "email" or "phone", so every submission reaches one contact`);
    }
    if (total > FORM_MAX_TOTAL_LENGTH) {
      add("manifest.form-length", F, `${at}/fields`, `the fields of form ${form.id} accept ${total} characters in all (maxLength, default ${FORM_FIELD_DEFAULT_MAX_LENGTH} each); the limit is ${FORM_MAX_TOTAL_LENGTH}`);
    }
    if (form.event !== void 0) {
      if (!form.event.startsWith(`${m.name}.`)) add("manifest.event-prefix", F, `${at}/event`, `a form's event starts with "${m.name}."`);
      else if (!emits.has(form.event)) add("manifest.form-event", F, `${at}/event`, `"${form.event}" is not listed in events.emits; list it there so subscribers see it at install`);
    }
    if (form.thanksPath !== void 0) {
      const problem2 = pagePathProblem(form.thanksPath);
      if (problem2) add("manifest.form-path", F, `${at}/thanksPath`, problem2);
    }
  });
}
var MAX_PAGE_PATH = 100;
function pagePathProblem(path) {
  if (!path.startsWith("/")) return "a page path starts with /";
  if (path === "/") return "a page path cannot be / itself";
  if (path.length > MAX_PAGE_PATH) return `a page path is at most ${MAX_PAGE_PATH} characters`;
  if (!/^[a-z0-9\/-]+$/.test(path)) return "a page path uses only lowercase letters, digits, - and /";
  if (path.includes("//")) return "a page path has no //";
  if (path.endsWith("/")) return "a page path does not end with /";
  return null;
}
function checkPluginSchema(schema, path, add, isInput = false) {
  const F = "manifest.json";
  for (const problem2 of unsupportedKeywords(schema, { pluginSchema: true })) add("manifest.plugin-schema", F, path, problem2);
  if (isInput) {
    if (schema.type !== "object") add("manifest.plugin-schema", F, `${path}/type`, 'an action inputSchema has root "type": "object"');
    if (schema.additionalProperties !== false) add("manifest.plugin-schema", F, `${path}/additionalProperties`, 'an action inputSchema sets "additionalProperties": false');
  }
}
function versionSupported(v) {
  const [major, minor] = v.split(".").map(Number);
  const [kMajor, kMinor] = CONTRACT_VERSION.split(".").map(Number);
  return major === kMajor && minor <= kMinor;
}
function hostCovers(allowed, host) {
  if (allowed === host) return true;
  if (!allowed.startsWith("*.")) return false;
  const base = allowed.slice(2);
  return host === base || host.endsWith(`.${base}`);
}
var CRON_FIELDS = [
  ["minute", 0, 59],
  ["hour", 0, 23],
  ["day of month", 1, 31],
  ["month", 1, 12],
  ["day of week", 0, 6]
];
function cronProblem(expr) {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return `cron needs 5 fields (minute hour day-of-month month day-of-week), got ${parts.length}`;
  for (const [i, part] of parts.entries()) {
    const [field, lo, hi] = CRON_FIELDS[i];
    for (const item of part.split(",")) {
      const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
      if (!m) return `${field}: "${item}" is not a number, range, list or step`;
      const nums = [m[2], m[3]].filter((x) => x !== void 0).map(Number);
      if (nums.some((n) => n < lo || n > hi)) return `${field}: values must be ${lo}-${hi}`;
      if (nums.length === 2 && nums[0] > nums[1]) return `${field}: range "${item}" is backwards`;
      if (m[4] !== void 0 && Number(m[4]) === 0) return `${field}: step cannot be 0`;
    }
  }
  return null;
}
function checkUi(ui, m, add) {
  const F = "ui.json";
  if (ui.contractVersion !== m.contractVersion) add("ui.contract-version", F, "/contractVersion", `ui.json says ${ui.contractVersion}, manifest.json says ${m.contractVersion}`);
  const actions = new Map(m.actions.map((a) => [a.name, a]));
  const scopes = new Set(effectiveScopes(m.scopes));
  const ids = /* @__PURE__ */ new Set();
  const claim = (id, path) => {
    if (ids.has(id)) add("ui.duplicate-id", F, path, `id "${id}" is used twice`);
    ids.add(id);
  };
  const ref = (name, kind, path) => {
    if (typeof name !== "string") return void 0;
    const a = actions.get(name);
    if (!a) add("ui.action-unknown", F, path, `no action named "${name}" in manifest.json`);
    else if (a.kind !== kind) add("ui.action-kind", F, path, `"${name}" is a ${a.kind}; this needs a ${kind} action`);
    return a;
  };
  ui.pages.forEach((page, p) => {
    claim(page.id, `/pages/${p}/id`);
    page.components.forEach((c, i) => {
      const at = `/pages/${p}/components/${i}`;
      claim(c.id, `${at}/id`);
      switch (c.type) {
        case "Form": {
          const action = ref(c.action, "command", `${at}/action`);
          checkFormFields(c, action, at, add);
          break;
        }
        case "DataTable":
        case "StatCard":
          ref(c.source, "query", `${at}/source`);
          break;
        case "Kanban":
          ref(c.source, "query", `${at}/source`);
          if (c.move !== void 0) ref(c.move, "command", `${at}/move`);
          break;
        case "ApprovalCard":
          if (!APPROVAL_SOURCES().some((s) => scopes.has(s))) {
            add("ui.approval-scope", F, at, `ApprovalCard lists approvals this plugin creates; it needs one of ${APPROVAL_SOURCES().join(", ")}`);
          }
          break;
      }
    });
  });
}
function checkFormFields(form, action, at, add) {
  const F = "ui.json";
  const fields = form.fields;
  fields.forEach((f, i) => {
    if (f.input === "select" && !f.options) add("ui.form-options", F, `${at}/fields/${i}`, "a select field needs options");
    if (f.input !== "select" && f.options) add("ui.form-options", F, `${at}/fields/${i}/options`, "options are only for select fields");
  });
  if (!action || action.kind !== "command") return;
  const props = action.inputSchema.properties ?? {};
  const required = action.inputSchema.required ?? [];
  const names = new Set(fields.map((f) => f.name));
  fields.forEach((f, i) => {
    if (!Object.hasOwn(props, f.name)) add("ui.form-field-unknown", F, `${at}/fields/${i}/name`, `"${f.name}" is not a property of ${action.name}'s inputSchema`);
  });
  for (const r of required) {
    if (!names.has(r)) add("ui.form-field-missing", F, `${at}/fields`, `${action.name} requires "${r}" but the form has no field for it`);
  }
}
var RESERVED_SQL_NAME = /\b(_os_[a-z0-9_]*|_cf_[a-z0-9_]*|sqlite_[a-z0-9_]*)\b/i;
var FORBIDDEN_SQL = /^\s*(ATTACH|DETACH|PRAGMA|VACUUM|BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;
function migrationFiles(files) {
  return Object.keys(files).filter((f) => MIGRATION_FILE.test(f)).sort();
}
function checkMigrations(files, add) {
  const list = migrationFiles(files);
  list.forEach((file, i) => {
    const n = Number(MIGRATION_FILE.exec(file)[1]);
    if (n !== i + 1) add("migrations.sequence", file, "", `expected migration number ${String(i + 1).padStart(4, "0")}; numbers start at 0001 with no gaps or repeats`);
    const sql = stripSql(files[file]);
    const statements = sql.split(";").filter((s) => s.trim() !== "");
    if (statements.length === 0) add("migrations.empty", file, "", "migration has no SQL statements");
    const reserved = RESERVED_SQL_NAME.exec(sql);
    if (reserved) add("migrations.reserved", file, "", `"${reserved[1]}" uses a reserved prefix (_os_, _cf_, sqlite_)`);
    for (const s of statements) {
      const bad3 = FORBIDDEN_SQL.exec(s);
      if (bad3) add("migrations.statement", file, "", `${bad3[1].toUpperCase()} is not allowed in a migration`);
    }
  });
}
function stripSql(sql) {
  return sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]/g, (m) => {
    if (m.startsWith("'")) return "''";
    if (m.startsWith("--") || m.startsWith("/*")) return " ";
    return ` ${m.slice(1, -1).replace(/[^A-Za-z0-9_]/g, "_")} `;
  });
}
function checkWorker(source, add) {
  const F = "worker.ts";
  const code = stripJsComments(source);
  const lineOf = (index) => `line ${code.slice(0, index).split("\n").length}`;
  const staticImport = /(?:^|[^\w$.])(import|export)\b\s*(type\b\s*)?([\w*{}\s,$]*?)\s*from\s*(["'])([^"'\n]*)\4/g;
  for (const m of code.matchAll(staticImport)) {
    const [, keyword, typeKeyword, clause, , specifier] = m;
    const at = lineOf(m.index + m[0].indexOf(keyword));
    if (specifier !== CONTRACT_TYPES_MODULE) {
      add("worker.import", F, at, importMessage(specifier));
    } else if (!typeKeyword && !allInlineTypes(clause)) {
      add("worker.value-import", F, at, `${keyword} from "${CONTRACT_TYPES_MODULE}" must be type-only: write "${keyword} type { ... }"`);
    }
  }
  for (const m of code.matchAll(/(?:^|[^\w$.])import\s*(["'])([^"'\n]*)\1/g)) {
    add("worker.import", F, lineOf(m.index), importMessage(m[2]));
  }
  for (const m of code.matchAll(/\bimport\s*\(/g)) add("worker.dynamic-import", F, lineOf(m.index), "dynamic import() is not allowed");
  for (const m of code.matchAll(/\brequire\s*\(/g)) add("worker.require", F, lineOf(m.index), "require() is not allowed");
  if (!/(?:^|[\s;{}])export\s+default\b/.test(code)) add("worker.default-export", F, "", "worker.ts must `export default { actions: { ... } } satisfies Plugin<Scopes>`");
}
function allInlineTypes(clause) {
  const inner = /^\{([\s\S]*)\}$/.exec(clause.trim());
  if (!inner) return false;
  const names = inner[1].split(",").map((s) => s.trim()).filter(Boolean);
  return names.length > 0 && names.every((n) => n.startsWith("type "));
}
function importMessage(specifier) {
  const why = specifier.startsWith("node:") ? "Node built-ins do not exist in the sandbox" : specifier.startsWith("cloudflare:") ? "the kernel wraps the plugin in its own Worker classes, so plugins do not import Workers runtime modules" : /^(\.|\/)/.test(specifier) ? "a v0 bundle has a single worker.ts" : /^[a-z]+:/i.test(specifier) ? "URL imports are not allowed" : "npm packages are not allowed in contract v0 (the build would fetch them from the registry); use core stubs";
  return `import of "${specifier}" is not allowed: ${why}. The only allowed import is \`import type { ... } from "${CONTRACT_TYPES_MODULE}"\`.`;
}
function stripJsComments(src) {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") out += " ", i++;
    } else if (c === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\") j++;
        else if (c !== "`" && src[j] === "\n") break;
        j++;
      }
      out += src.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}
function validateUpgrade(installed, next) {
  const report = validateBundle(next);
  const errors = [...report.errors];
  const add = (code, file, path, message) => errors.push({ code, file, path, message });
  const before2 = safeManifest(installed);
  const after = report.manifest;
  const oldMigrations = migrationFiles(installed);
  const newMigrations = migrationFiles(next);
  for (const file of oldMigrations) {
    if (!Object.hasOwn(next, file)) add("upgrade.migration-removed", file, "", "applied migrations cannot be removed; add a new migration that undoes the change");
    else if (normalizeText(installed[file]) !== normalizeText(next[file])) add("upgrade.migration-changed", file, "", "applied migrations cannot be edited; add a new migration instead");
  }
  if (before2 && after) {
    if (before2.name !== after.name) add("upgrade.name-changed", "manifest.json", "/name", `name changed from ${before2.name} to ${after.name}`);
    if (compareSemver(after.version, before2.version) <= 0) add("upgrade.version-not-greater", "manifest.json", "/version", `version ${after.version} must be greater than the installed ${before2.version}`);
  }
  const oldScopes = new Set(effectiveScopes(before2?.scopes ?? []));
  const newScopes = effectiveScopes(after?.scopes ?? []);
  const oldHosts = new Set(before2?.http?.allowedHosts ?? []);
  const addedScopes = newScopes.filter((s) => !oldScopes.has(s));
  const addedHosts = (after?.http?.allowedHosts ?? []).filter((h) => !oldHosts.has(h));
  const oldCredentials = new Map((before2?.http?.credentials ?? []).map((c) => [c.name, new Set(c.hosts)]));
  const newCredentials = after?.http?.credentials ?? [];
  const addedCredentials = newCredentials.map((c) => c.name).filter((n) => !oldCredentials.has(n));
  const changedCredentials = newCredentials.filter((c) => oldCredentials.has(c.name) && c.hosts.some((h) => !oldCredentials.get(c.name).has(h))).map((c) => c.name);
  const oldSubscriptions = new Set(before2?.events?.subscribes ?? []);
  const addedSubscriptions = (after?.events?.subscribes ?? []).filter((t) => !oldSubscriptions.has(t));
  const oldForms = new Map((before2?.public?.forms ?? []).map((f) => [f.id, canonicalJson(f)]));
  const changedForms = (after?.public?.forms ?? []).filter((f) => oldForms.get(f.id) !== canonicalJson(f)).map((f) => f.id);
  return {
    ok: errors.length === 0,
    errors,
    manifest: after,
    addedScopes,
    removedScopes: [...oldScopes].filter((s) => !newScopes.includes(s)).sort(),
    addedHosts,
    addedCredentials,
    changedCredentials,
    addedSubscriptions,
    addedMigrations: newMigrations.filter((f) => !oldMigrations.includes(f)),
    changedForms,
    removedForms: [...oldForms.keys()].filter((id) => !(after?.public?.forms ?? []).some((f) => f.id === id)),
    needsConsent: addedScopes.length + addedHosts.length + addedCredentials.length + changedCredentials.length + addedSubscriptions.length + changedForms.length > 0
  };
}
function safeManifest(files) {
  try {
    return JSON.parse(files["manifest.json"]);
  } catch {
    return void 0;
  }
}
function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v !== null && typeof v === "object") {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}
var normalizeText = (s) => s.replace(/\r\n/g, "\n");
function compareSemver(a, b) {
  const parse = (v) => {
    const [core, pre] = v.split("-", 2);
    return { nums: core.split(".").map(Number), pre };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] - y.nums[i];
  if (x.pre === y.pre) return 0;
  if (x.pre === void 0) return 1;
  if (y.pre === void 0) return -1;
  return x.pre < y.pre ? -1 : 1;
}

// src/shell/digest.ts
function canonicalJson2(value) {
  if (value === null || typeof value !== "object") {
    const s = JSON.stringify(value);
    if (s === void 0) throw new Error("canonicalJson: value is not JSON");
    return s;
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson2).join(",")}]`;
  const keys2 = Object.keys(value).filter((k) => value[k] !== void 0).sort();
  return `{${keys2.map((k) => `${JSON.stringify(k)}:${canonicalJson2(value[k])}`).join(",")}}`;
}
async function payloadDigest(payload) {
  const bytes = new TextEncoder().encode(canonicalJson2(payload));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// worker/kernel/schema.ts
var KERNEL_MIGRATIONS = [
  {
    name: "0001_identity",
    statements: [
      `CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('owner', 'marketer', 'staff')),
        pw_hash TEXT,
        pw_salt TEXT,
        pw_iterations INTEGER,
        invite_hash TEXT UNIQUE,
        invite_expires_at TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users (id),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id)`
    ]
  },
  {
    name: "0002_vault",
    statements: [
      `CREATE TABLE IF NOT EXISTS vault (
        plugin TEXT NOT NULL,
        name TEXT NOT NULL,
        iv TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        key_version INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        PRIMARY KEY (plugin, name)
      )`
    ]
  },
  {
    name: "0003_business_graph",
    statements: [
      `CREATE TABLE IF NOT EXISTS companies (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        domain TEXT UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS contacts (
        id TEXT PRIMARY KEY,
        name TEXT,
        email TEXT UNIQUE,
        phone TEXT UNIQUE,
        notes TEXT,
        tags TEXT NOT NULL DEFAULT '[]',
        company_id TEXT REFERENCES companies (id),
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS deals (
        id TEXT PRIMARY KEY,
        contact_id TEXT NOT NULL REFERENCES contacts (id),
        title TEXT NOT NULL,
        stage TEXT NOT NULL,
        amount INTEGER,
        currency TEXT,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS deals_contact ON deals (contact_id, updated_at)`,
      // The one chronological activity timeline. Append only: the kernel has
      // no code that updates or deletes a row.
      `CREATE TABLE IF NOT EXISTS timeline (
        id TEXT PRIMARY KEY,
        contact_id TEXT NOT NULL REFERENCES contacts (id),
        source TEXT NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        data TEXT,
        at TEXT NOT NULL,
        seq INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS timeline_contact ON timeline (contact_id, at, seq)`
    ]
  },
  {
    name: "0004_plugin_registry",
    statements: [
      // A read copy of what each PluginSupervisor holds, so the kernel can
      // list installed plugins (shell, event fan-out, cron). The supervisor
      // Durable Object stays the source of truth.
      `CREATE TABLE IF NOT EXISTS plugins (
        name TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        version TEXT NOT NULL,
        manifest TEXT NOT NULL,
        installed_at TEXT NOT NULL
      )`
    ]
  },
  {
    name: "0005_events_workflows_notify",
    statements: [
      // In-app notifications to workspace users (core.notify team).
      `CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users (id),
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        link TEXT,
        created_at TEXT NOT NULL,
        read_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS notifications_user ON notifications (user_id, created_at)`,
      // Every event emitted by a plugin or the core.
      // Every event emitted by a plugin or the core, with its causation:
      // `root_id` is the first event of the chain, `depth` the number of
      // handler hops before it, `chain` the plugins whose handlers are on the
      // path, `caused_by` the plugin whose call produced it (for rate limits),
      // `status` "delivering" or "cut" (not delivered, see events.ts).
      `CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        source TEXT NOT NULL,
        payload TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        root_id TEXT NOT NULL,
        depth INTEGER NOT NULL,
        chain TEXT NOT NULL,
        caused_by TEXT,
        status TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS events_caused_by ON events (caused_by, occurred_at)`,
      // A plain-English log per plugin of what the kernel did about it
      // (CLAUDE.md risk 1), starting with event chains the kernel cut.
      `CREATE TABLE IF NOT EXISTS plugin_log (
        id TEXT PRIMARY KEY,
        plugin TEXT NOT NULL,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        message TEXT NOT NULL,
        data TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS plugin_log_plugin ON plugin_log (plugin, at)`,
      // Plugin workflow runs. `phase` is the kernel's own record of where the
      // run is parked, because the local runtime reports "running" for a
      // parked instance (docs/spike.md, issue #10).
      `CREATE TABLE IF NOT EXISTS workflow_runs (
        instance_id TEXT PRIMARY KEY,
        plugin TEXT NOT NULL,
        workflow TEXT NOT NULL,
        phase TEXT NOT NULL,
        outcome TEXT,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS workflow_runs_plugin ON workflow_runs (plugin, started_at)`,
      // Files a person uploads so a plugin can ask for sign-off on them
      // (approval items of kind "asset"). Served same-origin from
      // /api/assets/:id.
      `CREATE TABLE IF NOT EXISTS assets (
        id TEXT PRIMARY KEY,
        content_type TEXT NOT NULL,
        bytes BLOB NOT NULL,
        size INTEGER NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`
    ]
  },
  {
    // Issue #7: tokens for the MCP endpoint (/mcp). An Owner creates one for
    // a workspace user; the token is shown once and only its SHA-256 is
    // stored. Revoking keeps the row (revoked_at) so the list shows it.
    name: "0006_mcp_tokens",
    statements: [
      `CREATE TABLE IF NOT EXISTS mcp_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users (id),
        token_hash TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS mcp_tokens_user ON mcp_tokens (user_id)`
    ]
  },
  {
    // Issue #27: live plugin previews per user, and every preview code load
    // in the last hour, for the caps in preview-cap.ts.
    name: "0007_previews",
    statements: [
      `CREATE TABLE IF NOT EXISTS previews (
        id TEXT PRIMARY KEY,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS previews_user ON previews (created_by, expires_at)`,
      `CREATE TABLE IF NOT EXISTS preview_loads (
        id TEXT PRIMARY KEY,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS preview_loads_user ON preview_loads (created_by, created_at)`
    ]
  },
  {
    // Issue #21: disabled users, the password hash algorithm per user (rows
    // with a password before this can only be PBKDF2-SHA256), the login rate
    // limit, and an index for purging expired sessions. ADD COLUMN has no IF
    // NOT EXISTS; migrate() handles two isolates racing on it.
    name: "0008_user_disable_login_limit",
    statements: [
      `ALTER TABLE users ADD COLUMN pw_algorithm TEXT`,
      `UPDATE users SET pw_algorithm = 'pbkdf2-sha256' WHERE pw_hash IS NOT NULL AND pw_algorithm IS NULL`,
      `ALTER TABLE users ADD COLUMN disabled_at TEXT`,
      `ALTER TABLE users ADD COLUMN disabled_by TEXT`,
      `CREATE INDEX IF NOT EXISTS sessions_expires ON sessions (expires_at)`,
      `CREATE TABLE IF NOT EXISTS login_attempts (
        id INTEGER PRIMARY KEY,
        key TEXT NOT NULL,
        at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS login_attempts_key ON login_attempts (key, at)`,
      `CREATE INDEX IF NOT EXISTS login_attempts_at ON login_attempts (at)`
    ]
  },
  {
    // Issue #25: the plugin log is read by kind and pruned by age.
    name: "0009_plugin_log_indexes",
    statements: [
      `CREATE INDEX IF NOT EXISTS plugin_log_kind ON plugin_log (plugin, kind, at)`,
      `CREATE INDEX IF NOT EXISTS plugin_log_at ON plugin_log (at)`
    ]
  },
  {
    // Issue #76 (docs/public.md sections 6 and 9a): the pages store, the
    // business identity settings and the one-hour draft previews. One live
    // page per path (`pages`); every approved version is kept in
    // `page_versions`, with who approved it and, once taken down, who
    // unpublished it. The kernel serves the stored `document`, never the
    // plugin's bytes.
    name: "0010_pages",
    statements: [
      `CREATE TABLE IF NOT EXISTS page_versions (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        plugin TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        fragment TEXT NOT NULL,
        css TEXT NOT NULL,
        document TEXT NOT NULL,
        style_hash TEXT NOT NULL,
        assets TEXT NOT NULL,
        forms TEXT NOT NULL,
        links TEXT NOT NULL,
        approval_id TEXT NOT NULL UNIQUE,
        approved_by TEXT NOT NULL,
        published_at TEXT NOT NULL,
        unpublished_at TEXT,
        unpublished_by TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS page_versions_path ON page_versions (path, published_at)`,
      `CREATE TABLE IF NOT EXISTS pages (
        path TEXT PRIMARY KEY,
        plugin TEXT NOT NULL,
        version_id TEXT NOT NULL REFERENCES page_versions (id),
        published_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS pages_plugin ON pages (plugin)`,
      `CREATE TABLE IF NOT EXISTS page_previews (
        id TEXT PRIMARY KEY,
        plugin TEXT NOT NULL,
        created_by TEXT,
        path TEXT NOT NULL,
        url TEXT NOT NULL,
        document TEXT NOT NULL,
        assets TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS page_previews_plugin ON page_previews (plugin, expires_at)`,
      `CREATE TABLE IF NOT EXISTS business_identity (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        name TEXT NOT NULL,
        address TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL
      )`
    ]
  },
  {
    // Issue #78 (docs/public.md section 7): the public form endpoint.
    // - page_versions.form_snapshots: each placed form as the kernel rendered
    //   it into the stored document at publish (its declaration, that
    //   declaration's hash, the consent text and identity line shown).
    // - form_counters: fixed-window counters, one row per key and window,
    //   with that key's limit; `ends_at` (ms) lets the cron delete ended
    //   windows. Client keys hold a SHA-256 of the client IP, never the IP.
    // - consents: what a visitor agreed to, with the exact text shown.
    // - timeline.origin: "form" for entries the kernel wrote from a public
    //   form, so they come back as untrusted text with source "form".
    name: "0011_forms",
    statements: [
      `ALTER TABLE page_versions ADD COLUMN form_snapshots TEXT NOT NULL DEFAULT '[]'`,
      `ALTER TABLE timeline ADD COLUMN origin TEXT`,
      `CREATE TABLE IF NOT EXISTS form_counters (
        key TEXT NOT NULL,
        window_start INTEGER NOT NULL,
        lim INTEGER NOT NULL,
        n INTEGER NOT NULL,
        ends_at INTEGER NOT NULL,
        PRIMARY KEY (key, window_start)
      )`,
      `CREATE INDEX IF NOT EXISTS form_counters_ends ON form_counters (ends_at)`,
      `CREATE TABLE IF NOT EXISTS consents (
        id TEXT PRIMARY KEY,
        contact_id TEXT NOT NULL REFERENCES contacts (id),
        purpose TEXT NOT NULL,
        text TEXT NOT NULL,
        text_sha256 TEXT NOT NULL,
        method TEXT NOT NULL,
        plugin TEXT NOT NULL,
        form_id TEXT NOT NULL,
        page_path TEXT NOT NULL,
        page_version_id TEXT NOT NULL,
        given_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS consents_contact ON consents (contact_id, given_at)`
    ]
  },
  {
    // Issue #97: the images the live pages use, one row per image and path,
    // with the SHA-256 recorded when that page was published. The public
    // router looks an image up here by key instead of reading the asset list
    // of every live page. Every change to `pages` rewrites its path's rows in
    // the same D1 batch (pages.ts liveAssetStatements), so the two always
    // agree. Filled here from the pages already live.
    name: "0012_live_page_assets",
    statements: [
      `CREATE TABLE IF NOT EXISTS live_page_assets (
        asset_id TEXT NOT NULL,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        PRIMARY KEY (asset_id, path)
      )`,
      `CREATE INDEX IF NOT EXISTS live_page_assets_path ON live_page_assets (path)`,
      `INSERT OR IGNORE INTO live_page_assets (asset_id, path, sha256)
        SELECT json_extract(j.value, '$.assetId'), p.path, json_extract(j.value, '$.sha256')
        FROM pages p JOIN page_versions v ON v.id = p.version_id JOIN json_each(v.assets) j`
    ]
  }
];
var SchemaAheadError = class extends Error {
  unknown;
  constructor(unknown) {
    super(`the database has kernel migrations this version does not know (${unknown.join(", ")}); was opensignoff rolled back?`);
    this.name = "SchemaAheadError";
    this.unknown = unknown;
  }
};
var ready = /* @__PURE__ */ new WeakMap();
async function migrate(db, migrations = KERNEL_MIGRATIONS) {
  await db.prepare("CREATE TABLE IF NOT EXISTS _kernel_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)").run();
  const applied = async () => new Set((await db.prepare("SELECT name FROM _kernel_migrations").all()).results.map((r) => r.name));
  const done = await applied();
  const known = new Set(migrations.map((m) => m.name));
  const unknown = [...done].filter((n) => !known.has(n)).sort();
  if (unknown.length > 0) throw new SchemaAheadError(unknown);
  for (const m of migrations) {
    if (done.has(m.name)) continue;
    try {
      await db.batch([
        ...m.statements.map((s) => db.prepare(s)),
        db.prepare("INSERT OR IGNORE INTO _kernel_migrations (name, applied_at) VALUES (?, ?)").bind(m.name, (/* @__PURE__ */ new Date()).toISOString())
      ]);
    } catch (err) {
      if (!(await applied()).has(m.name)) throw err;
    }
  }
}
async function database(env) {
  let p = ready.get(env.DB);
  if (!p) {
    p = migrate(env.DB).catch((err) => {
      ready.delete(env.DB);
      throw err;
    });
    ready.set(env.DB, p);
  }
  await p;
  return env.DB;
}
var SCHEMA_AHEAD_TEXT = "opensignoff is unavailable: its database is newer than this version. Please try again later.\n";
async function schemaRefusal(env) {
  try {
    await database(env);
    return null;
  } catch (err) {
    if (!(err instanceof SchemaAheadError)) return null;
    console.error(`opensignoff: refusing /api, /mcp and the public routes: ${err.message}`);
    return new Response(SCHEMA_AHEAD_TEXT, {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" }
    });
  }
}

// worker/kernel/identity.ts
var ROLES = ["owner", "marketer", "staff"];
var PW_ALGORITHM = "pbkdf2-sha256";
var PBKDF2_ITERATIONS = 1e5;
var PASSWORD_MIN = 12;
var PASSWORD_MAX = 256;
var SESSION_COOKIE = "__Host-os_session";
var SESSION_HOURS = 12;
var INVITE_HOURS = 72;
var enc = new TextEncoder();
function b64(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
function unb64(text) {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
var b64url = (bytes) => b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
var randomToken = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
async function sameSecret(a, b) {
  const [x, y] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  return sameBytes(new Uint8Array(x), new Uint8Array(y));
}
async function hashPassword(password, salt, iterations) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256));
}
function passwordProblem(password) {
  if (typeof password !== "string") return "password must be a string";
  if (password.length < PASSWORD_MIN) return `password must be at least ${PASSWORD_MIN} characters`;
  if (password.length > PASSWORD_MAX) return `password must be at most ${PASSWORD_MAX} characters`;
  return null;
}
var EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
function normalizeEmail(email) {
  if (typeof email !== "string") return null;
  const e = email.trim().toLowerCase();
  return e.length <= 254 && EMAIL.test(e) ? e : null;
}
var toUser = (r) => ({
  id: r.id,
  email: r.email,
  name: r.name,
  role: r.role,
  createdAt: r.created_at,
  active: r.pw_hash !== null && r.disabled_at === null,
  disabled: r.disabled_at !== null
});
async function getUser(env, id) {
  const db = await database(env);
  const row = await db.prepare("SELECT * FROM users WHERE id = ?").bind(id).first();
  return row ? toUser(row) : null;
}
async function listUsers(env, filter = {}) {
  const db = await database(env);
  const rows = (await db.prepare("SELECT * FROM users ORDER BY created_at, id").all()).results;
  return rows.map(toUser).filter((u) => !filter.roles || filter.roles.includes(u.role));
}
var refuse = (status, code, message) => ({ ok: false, status, code, message });
async function storePassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await hashPassword(password, salt, PBKDF2_ITERATIONS);
  return { pw_hash: b64(hash), pw_salt: b64(salt), pw_iterations: PBKDF2_ITERATIONS, pw_algorithm: PW_ALGORITHM };
}
async function setupOwner(env, input) {
  if (!env.SETUP_TOKEN) return refuse(503, "setup.unavailable", "Setup is not configured on this server.");
  if (typeof input.token !== "string" || !await sameSecret(input.token, env.SETUP_TOKEN)) return refuse(403, "setup.token", "The setup token is not valid.");
  const email = normalizeEmail(input.email);
  if (!email) return refuse(400, "input.invalid", "A valid email is required.");
  if (typeof input.name !== "string" || input.name.trim() === "" || input.name.length > 120) return refuse(400, "input.invalid", "A name of 1 to 120 characters is required.");
  const pw = passwordProblem(input.password);
  if (pw) return refuse(400, "input.invalid", pw);
  const db = await database(env);
  const id = crypto.randomUUID();
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const stored = await storePassword(input.password);
  const res = await db.prepare(
    "INSERT INTO users (id, email, name, role, pw_hash, pw_salt, pw_iterations, pw_algorithm, created_at) SELECT ?, ?, ?, 'owner', ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users)"
  ).bind(id, email, input.name.trim(), stored.pw_hash, stored.pw_salt, stored.pw_iterations, stored.pw_algorithm, now).run();
  if (res.meta.changes !== 1) return refuse(409, "setup.done", "This workspace already has an owner.");
  return { ok: true, user: await getUser(env, id) };
}
async function inviteUser(env, input) {
  const email = normalizeEmail(input.email);
  if (!email) return refuse(400, "input.invalid", "A valid email is required.");
  if (typeof input.name !== "string" || input.name.trim() === "" || input.name.length > 120) return refuse(400, "input.invalid", "A name of 1 to 120 characters is required.");
  if (!ROLES.includes(input.role)) return refuse(400, "input.invalid", "role must be owner, marketer or staff.");
  const db = await database(env);
  const token = randomToken();
  const id = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + INVITE_HOURS * 36e5).toISOString();
  try {
    await db.prepare("INSERT INTO users (id, email, name, role, invite_hash, invite_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(id, email, input.name.trim(), input.role, await sha256(token), expiresAt, (/* @__PURE__ */ new Date()).toISOString()).run();
  } catch (err) {
    if (/UNIQUE/i.test(String(err))) return refuse(409, "user.exists", "A user with this email already exists.");
    throw err;
  }
  return { ok: true, user: await getUser(env, id), inviteToken: token, expiresAt };
}
async function acceptInvite(env, input) {
  if (typeof input.token !== "string" || input.token === "") return refuse(400, "input.invalid", "token is required.");
  const pw = passwordProblem(input.password);
  if (pw) return refuse(400, "input.invalid", pw);
  const db = await database(env);
  const tokenHash = await sha256(input.token);
  const found = await db.prepare("SELECT id FROM users WHERE invite_hash = ? AND invite_expires_at > ? AND pw_hash IS NULL AND disabled_at IS NULL").bind(tokenHash, (/* @__PURE__ */ new Date()).toISOString()).first();
  if (!found) return refuse(403, "invite.invalid", "The invite is not valid or has expired.");
  const stored = await storePassword(input.password);
  const row = await db.prepare(
    "UPDATE users SET pw_hash = ?, pw_salt = ?, pw_iterations = ?, pw_algorithm = ?, invite_hash = NULL, invite_expires_at = NULL WHERE invite_hash = ? AND invite_expires_at > ? AND pw_hash IS NULL AND disabled_at IS NULL RETURNING *"
  ).bind(stored.pw_hash, stored.pw_salt, stored.pw_iterations, stored.pw_algorithm, tokenHash, (/* @__PURE__ */ new Date()).toISOString()).first();
  if (!row) return refuse(403, "invite.invalid", "The invite is not valid or has expired.");
  return { ok: true, user: toUser(row) };
}
async function reissueInvite(env, userId) {
  const db = await database(env);
  const token = randomToken();
  const expiresAt = new Date(Date.now() + INVITE_HOURS * 36e5).toISOString();
  const row = await db.prepare("UPDATE users SET invite_hash = ?, invite_expires_at = ? WHERE id = ? AND pw_hash IS NULL AND disabled_at IS NULL RETURNING *").bind(await sha256(token), expiresAt, userId).first();
  if (!row) return refuse(404, "invite.unknown", "No pending invite for this user.");
  return { ok: true, user: toUser(row), inviteToken: token, expiresAt };
}
var DUMMY_SALT = new Uint8Array(16);
var LOGIN_WINDOW_MINUTES = 15;
var LOGIN_MAX_PER_EMAIL = 5;
var LOGIN_MAX_PER_IP = 30;
var WINDOW_MS = LOGIN_WINDOW_MINUTES * 6e4;
async function recordAttempt(db, key, max, now) {
  const since = new Date(now - WINDOW_MS).toISOString();
  const row = await db.prepare("INSERT INTO login_attempts (key, at) SELECT ?, ? WHERE (SELECT COUNT(*) FROM login_attempts WHERE key = ? AND at > ?) < ? RETURNING id").bind(key, new Date(now).toISOString(), key, since, max).first();
  if (row) return { ok: true, id: row.id };
  const oldest = await db.prepare("SELECT MIN(at) AS at FROM login_attempts WHERE key = ? AND at > ?").bind(key, since).first();
  const until = (oldest?.at ? Date.parse(oldest.at) : now) + WINDOW_MS;
  return { ok: false, retryAfter: Math.max(1, Math.ceil((until - now) / 1e3)) };
}
var tooMany = (retryAfter) => ({
  ...refuse(429, "auth.rate_limited", "Too many failed sign-in attempts. Wait a few minutes and try again."),
  retryAfter
});
async function checkLogin(env, input, from = {}) {
  const email = normalizeEmail(input.email);
  const password = typeof input.password === "string" && input.password.length <= PASSWORD_MAX ? input.password : "";
  const db = await database(env);
  const now = Date.now();
  const ipKey = from.ip ? `ip:${await sha256(from.ip)}` : null;
  const emailKey = email ? `email:${await sha256(email)}` : null;
  let emailAttempt = null;
  if (emailKey) {
    const a = await recordAttempt(db, emailKey, LOGIN_MAX_PER_EMAIL, now);
    if (!a.ok) return tooMany(a.retryAfter);
    emailAttempt = a.id;
  }
  let ipAttempt = null;
  if (ipKey) {
    const a = await recordAttempt(db, ipKey, LOGIN_MAX_PER_IP, now);
    if (!a.ok) {
      if (emailAttempt !== null) await db.prepare("DELETE FROM login_attempts WHERE id = ?").bind(emailAttempt).run();
      return tooMany(a.retryAfter);
    }
    ipAttempt = a.id;
  }
  const failed = refuse(401, "auth.failed", "The email or password is not correct.");
  const row = email ? await db.prepare("SELECT * FROM users WHERE email = ?").bind(email).first() : null;
  const algorithm = row?.pw_algorithm ?? PW_ALGORITHM;
  if (row && row.pw_hash !== null && algorithm !== PW_ALGORITHM) console.error(`user ${row.id} has a password hash with unknown algorithm ${algorithm}`);
  if (!row || row.pw_hash === null || row.pw_salt === null || row.pw_iterations === null || row.disabled_at !== null || algorithm !== PW_ALGORITHM) {
    await hashPassword(password, DUMMY_SALT, PBKDF2_ITERATIONS);
    return failed;
  }
  const got = await hashPassword(password, unb64(row.pw_salt), row.pw_iterations);
  if (!sameBytes(got, unb64(row.pw_hash))) {
    if (row.pw_iterations < PBKDF2_ITERATIONS) await hashPassword(password, DUMMY_SALT, PBKDF2_ITERATIONS - row.pw_iterations);
    return failed;
  }
  if (emailKey) await db.prepare("DELETE FROM login_attempts WHERE key = ?").bind(emailKey).run();
  if (ipAttempt !== null) await db.prepare("DELETE FROM login_attempts WHERE id = ?").bind(ipAttempt).run();
  if (row.pw_algorithm !== PW_ALGORITHM || row.pw_iterations !== PBKDF2_ITERATIONS) {
    const stored = await storePassword(password);
    await db.prepare("UPDATE users SET pw_hash = ?, pw_salt = ?, pw_iterations = ?, pw_algorithm = ? WHERE id = ? AND pw_hash = ?").bind(stored.pw_hash, stored.pw_salt, stored.pw_iterations, stored.pw_algorithm, row.id, row.pw_hash).run();
  }
  return { ok: true, user: toUser(row) };
}
async function disableUser(env, actor, targetId) {
  if (targetId === actor.id) return refuse(409, "user.self", "You cannot disable your own account. Another Owner can.");
  const db = await database(env);
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const row = await db.prepare(
    `UPDATE users SET disabled_at = ?, disabled_by = ?, invite_hash = NULL, invite_expires_at = NULL
       WHERE id = ? AND disabled_at IS NULL
         AND (role <> 'owner' OR pw_hash IS NULL
              OR EXISTS (SELECT 1 FROM users o WHERE o.id <> users.id AND o.role = 'owner' AND o.pw_hash IS NOT NULL AND o.disabled_at IS NULL))
       RETURNING *`
  ).bind(now, actor.id, targetId).first();
  if (!row) {
    const current = await db.prepare("SELECT * FROM users WHERE id = ?").bind(targetId).first();
    if (!current) return refuse(404, "user.unknown", "No user with this id.");
    if (current.disabled_at !== null) return refuse(409, "user.disabled", "This user is already disabled.");
    return refuse(409, "user.last_owner", "This is the last active Owner, so it cannot be disabled.");
  }
  const sessions = await db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(targetId).run();
  const tokens = await db.prepare("UPDATE mcp_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(now, targetId).run();
  return { ok: true, user: toUser(row), sessionsEnded: sessions.meta.changes, tokensRevoked: tokens.meta.changes };
}
async function enableUser(env, targetId) {
  const db = await database(env);
  const row = await db.prepare("UPDATE users SET disabled_at = NULL, disabled_by = NULL WHERE id = ? AND disabled_at IS NOT NULL RETURNING *").bind(targetId).first();
  if (!row) {
    const current = await db.prepare("SELECT id FROM users WHERE id = ?").bind(targetId).first();
    if (!current) return refuse(404, "user.unknown", "No user with this id.");
    return refuse(409, "user.not_disabled", "This user is not disabled.");
  }
  return { ok: true, user: toUser(row) };
}
var PURGE_BATCH = 1e3;
async function purgeExpired(env, at = /* @__PURE__ */ new Date(), limit = PURGE_BATCH) {
  const db = await database(env);
  const sessions = await db.prepare("DELETE FROM sessions WHERE token_hash IN (SELECT token_hash FROM sessions WHERE expires_at <= ? LIMIT ?)").bind(at.toISOString(), limit).run();
  const attempts = await db.prepare("DELETE FROM login_attempts WHERE id IN (SELECT id FROM login_attempts WHERE at <= ? LIMIT ?)").bind(new Date(at.getTime() - WINDOW_MS).toISOString(), limit).run();
  return { sessions: sessions.meta.changes, loginAttempts: attempts.meta.changes };
}
async function createSession(env, userId) {
  const db = await database(env);
  const token = randomToken();
  const now = Date.now();
  const expiresAt = new Date(now + SESSION_HOURS * 36e5).toISOString();
  const r = await db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) SELECT ?, id, ?, ? FROM users WHERE id = ? AND disabled_at IS NULL").bind(await sha256(token), new Date(now).toISOString(), expiresAt, userId).run();
  return r.meta.changes > 0 ? { token, expiresAt } : null;
}
async function sessionUser(env, token) {
  const db = await database(env);
  const row = await db.prepare("SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ? AND u.pw_hash IS NOT NULL AND u.disabled_at IS NULL").bind(await sha256(token), (/* @__PURE__ */ new Date()).toISOString()).first();
  return row ? toUser(row) : null;
}
async function endSession(env, token) {
  const db = await database(env);
  await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(token)).run();
}
var sessionCookie = (token) => `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_HOURS * 3600}`;
var clearedCookie = () => `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
function cookieToken(header) {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === SESSION_COOKIE) return v.join("=") || null;
  }
  return null;
}

// worker/kernel/team.ts
var NotifyInputError = class extends Error {
};
async function notifyTeam(env, source, message) {
  if (typeof message !== "object" || message === null) throw new NotifyInputError("message must be an object");
  for (const k of Object.keys(message)) if (!["title", "body", "roles"].includes(k)) throw new NotifyInputError(`unknown field ${k}`);
  const { title, body } = message;
  if (typeof title !== "string" || title === "" || title.length > 120) throw new NotifyInputError("title must be 1 to 120 characters");
  if (typeof body !== "string" || body.length > 2e3) throw new NotifyInputError("body must be at most 2000 characters");
  let roles = ["owner"];
  if (message.roles !== void 0) {
    if (!Array.isArray(message.roles) || message.roles.length === 0 || !message.roles.every((r) => ROLES.includes(r))) throw new NotifyInputError("roles must be a non-empty list of owner, marketer, staff");
    roles = message.roles;
  }
  const users = (await listUsers(env, { roles })).filter((u) => u.active);
  return notifyUsers(env, source, users.map((u) => u.id), { title, body, link: null });
}
async function notifyUsers(env, source, userIds, n) {
  if (userIds.length === 0) return 0;
  const db = await database(env);
  const now = (/* @__PURE__ */ new Date()).toISOString();
  await db.batch(
    userIds.map(
      (u) => db.prepare("INSERT INTO notifications (id, user_id, source, title, body, link, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), u, source, n.title, n.body, n.link, now)
    )
  );
  return userIds.length;
}
async function listNotifications(env, userId, unreadOnly) {
  const db = await database(env);
  const rows = (await db.prepare(`SELECT * FROM notifications WHERE user_id = ? ${unreadOnly ? "AND read_at IS NULL" : ""} ORDER BY created_at DESC, id LIMIT 200`).bind(userId).all()).results;
  return rows.map((r) => ({ id: r.id, source: r.source, title: r.title, body: r.body, link: r.link, createdAt: r.created_at, readAt: r.read_at }));
}
async function markRead(env, userId, id) {
  const db = await database(env);
  const r = await db.prepare("UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE id = ? AND user_id = ?").bind((/* @__PURE__ */ new Date()).toISOString(), id, userId).run();
  return r.meta.changes > 0;
}

// worker/kernel/registry.ts
async function register(env, manifest, installedAt) {
  const db = await database(env);
  const displayName = manifest.displayName ?? manifest.name;
  await db.prepare(
    "INSERT INTO plugins (name, display_name, version, manifest, installed_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (name) DO UPDATE SET display_name = excluded.display_name, version = excluded.version, manifest = excluded.manifest, installed_at = excluded.installed_at"
  ).bind(manifest.name, displayName, manifest.version, JSON.stringify(manifest), installedAt).run();
}
async function installedPlugins(env) {
  const db = await database(env);
  const rows = (await db.prepare("SELECT * FROM plugins ORDER BY name").all()).results;
  return rows.map((r) => ({ name: r.name, displayName: r.display_name, version: r.version, manifest: JSON.parse(r.manifest), installedAt: r.installed_at }));
}
async function registryEntry(env, name) {
  return (await installedPlugins(env)).find((p) => p.name === name) ?? null;
}

// worker/kernel/events.ts
var EventInputError = class extends Error {
};
var MAX_HOPS = 5;
var EMIT_LIMIT_PER_MINUTE = 60;
var WRITE_EVENT_LIMIT_PER_MINUTE = 1e3;
var MAX_PAYLOAD = 64 * 1024;
function emitLimit(env) {
  if (testMode(env) && env.TEST_EMIT_LIMIT) return Number(env.TEST_EMIT_LIMIT);
  return EMIT_LIMIT_PER_MINUTE;
}
async function pluginLog(env, plugin, kind, message, data) {
  const db = await database(env);
  await db.prepare("INSERT INTO plugin_log (id, plugin, at, kind, message, data) VALUES (?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), plugin, (/* @__PURE__ */ new Date()).toISOString(), kind, message, data === void 0 ? null : JSON.stringify(data)).run();
}
var LOG_ATTENTION_KINDS = ["event.cut", "workflow.failed", "approval.failed"];
var LOG_ROUTINE_DAYS = 30;
var LOG_ATTENTION_DAYS = 365;
var LOG_TEXT_CAP = 2e3;
var LOG_PAGE = 200;
function pluginText(text) {
  return { kind: "untrusted_text", text: text.length > LOG_TEXT_CAP ? `${text.slice(0, LOG_TEXT_CAP)} [cut: ${text.length} characters in all]` : text, source: "plugin" };
}
var isLogCursor = (s) => /^\d{4}-\d\d-\d\dT[\d:.]+Z\|[\w-]{1,64}$/.test(s);
async function readPluginLog(env, plugin, opts = {}) {
  const db = await database(env);
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? LOG_PAGE), 1), LOG_PAGE);
  const where = ["plugin = ?"];
  const args = [plugin];
  if (opts.before !== void 0) {
    const bar = opts.before.indexOf("|");
    const at = opts.before.slice(0, bar);
    where.push("(at < ? OR (at = ? AND id < ?))");
    args.push(at, at, opts.before.slice(bar + 1));
  }
  if (opts.kinds && opts.kinds.length > 0) {
    where.push(`kind IN (${opts.kinds.map(() => "?").join(", ")})`);
    args.push(...opts.kinds);
  }
  const rows = (await db.prepare(`SELECT * FROM plugin_log WHERE ${where.join(" AND ")} ORDER BY at DESC, id DESC LIMIT ?`).bind(...args, limit + 1).all()).results;
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    log: page.map((r) => ({ id: r.id, at: r.at, kind: r.kind, message: r.message, data: r.data === null ? null : JSON.parse(r.data) })),
    next: rows.length > limit && last ? `${last.at}|${last.id}` : null
  };
}
var LOG_PRUNE_BATCH = 1e3;
async function prunePluginLog(env, at = /* @__PURE__ */ new Date(), limit = LOG_PRUNE_BATCH) {
  const db = await database(env);
  const day = 864e5;
  const keep = LOG_ATTENTION_KINDS.map(() => "?").join(", ");
  const routine = await db.prepare(`DELETE FROM plugin_log WHERE id IN (SELECT id FROM plugin_log WHERE kind NOT IN (${keep}) AND at <= ? LIMIT ?)`).bind(...LOG_ATTENTION_KINDS, new Date(at.getTime() - LOG_ROUTINE_DAYS * day).toISOString(), limit).run();
  const left = limit - routine.meta.changes;
  if (left <= 0) return routine.meta.changes;
  const old = await db.prepare("DELETE FROM plugin_log WHERE id IN (SELECT id FROM plugin_log WHERE at <= ? LIMIT ?)").bind(new Date(at.getTime() - LOG_ATTENTION_DAYS * day).toISOString(), left).run();
  return routine.meta.changes + old.meta.changes;
}
async function recordEcho(env, plugin, data) {
  try {
    await pluginLog(env, plugin, "event.echo", `The event ${data.type} was not delivered back to plugin ${plugin}, whose own handler caused it.`, data);
  } catch (err) {
    console.error(`could not log an echo for ${plugin}: ${errorMessage(err)}`);
  }
}
async function recordCut(env, plugin, reason, data) {
  try {
    const db = await database(env);
    const since = new Date(Date.now() - 10 * 6e4).toISOString();
    const recent = await db.prepare("SELECT 1 FROM plugin_log WHERE plugin = ? AND kind = 'event.cut' AND at > ? LIMIT 1").bind(plugin, since).first();
    await pluginLog(env, plugin, "event.cut", reason, data);
    if (!recent) {
      await notifyTeam(env, "core", { title: `Stopped an event chain from plugin ${plugin}`, body: `${reason} Details are in the plugin's log.` });
    }
  } catch (err) {
    console.error(`could not record a cut event chain for ${plugin}: ${errorMessage(err)}`);
  }
}
async function emitEvent(env, source, type, payload, causedBy, cause) {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) throw new EventInputError("payload must be an object");
  const text = JSON.stringify(payload);
  if (text.length > MAX_PAYLOAD) throw new EventInputError(`payload must be at most ${MAX_PAYLOAD} characters as JSON`);
  const db = await database(env);
  const eventId = crypto.randomUUID();
  const now = Date.now();
  const depth = cause ? cause.depth + 1 : 0;
  const chain = cause?.chain ?? [];
  let cut;
  if (depth >= MAX_HOPS) cut = `The event ${type} was ${depth} handler steps away from the event that started the chain; the limit is ${MAX_HOPS}. It was not delivered.`;
  if (!cut && causedBy) {
    const since = new Date(now - 6e4).toISOString();
    const writes = source === "core" && depth === 0;
    const sql = writes ? "SELECT COUNT(*) AS n FROM events WHERE caused_by = ? AND occurred_at > ? AND source = 'core' AND depth = 0" : "SELECT COUNT(*) AS n FROM events WHERE caused_by = ? AND occurred_at > ? AND NOT (source = 'core' AND depth = 0)";
    const { n } = await db.prepare(sql).bind(causedBy, since).first();
    if (writes && n >= WRITE_EVENT_LIMIT_PER_MINUTE) cut = `The CRM writes of plugin ${causedBy} caused more than ${WRITE_EVENT_LIMIT_PER_MINUTE} events in a minute. The event ${type} was not delivered; the write itself was saved.`;
    if (!writes && n >= emitLimit(env)) cut = `Plugin ${causedBy} caused more than ${emitLimit(env)} events in a minute. The event ${type} was not delivered.`;
  }
  await db.prepare("INSERT INTO events (id, type, source, payload, occurred_at, root_id, depth, chain, caused_by, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(eventId, type, source, text, new Date(now).toISOString(), cause?.rootId ?? eventId, depth, JSON.stringify(chain), causedBy, cut ? "cut" : "delivering").run();
  if (cut) {
    await recordCut(env, causedBy ?? source, cut, { eventId, type, depth, chain, rootId: cause?.rootId ?? eventId });
    return { eventId, delivered: false, cut };
  }
  await env.EVENT_DELIVERY.create({ id: eventId, params: { eventId } });
  return { eventId, delivered: true };
}
async function emitCoreEvent(env, type, payload, causedBy, cause) {
  try {
    await emitEvent(env, "core", type, payload, causedBy, cause);
  } catch (err) {
    console.error(`core event ${type} was not emitted: ${errorMessage(err)}`);
  }
}
async function loadEvent(env, eventId) {
  const db = await database(env);
  const r = await db.prepare("SELECT * FROM events WHERE id = ? AND status = 'delivering'").bind(eventId).first();
  if (!r) return null;
  return {
    event: { eventId: r.id, type: r.type, source: r.source, occurredAt: r.occurred_at, payload: { kind: "untrusted_data", value: JSON.parse(r.payload), source: "event" } },
    rootId: r.root_id,
    depth: r.depth,
    chain: JSON.parse(r.chain)
  };
}
var causeForHandler = (ev, plugin) => ({ rootId: ev.rootId, depth: ev.depth, chain: [...ev.chain, plugin] });
async function subscribersOf(env, type, chain = []) {
  const core = CORE_EVENTS.find((e) => e.type === type);
  return (await installedPlugins(env)).filter((p) => {
    if (chain.includes(p.name)) return false;
    const scopes = effectiveScopes(p.manifest.scopes);
    if (!scopes.includes("events.subscribe")) return false;
    if (!(p.manifest.events?.subscribes ?? []).includes(type)) return false;
    return !core || scopes.includes(core.requires);
  }).map((p) => p.name);
}

// worker/kernel/vault.ts
var KEY_VERSION = 1;
var enc2 = new TextEncoder();
async function vaultKey(env) {
  if (!env.VAULT_KEY) throw new Error("the vault key (VAULT_KEY) is not configured; credentials cannot be stored or used");
  let raw;
  try {
    raw = unb64(env.VAULT_KEY.trim());
  } catch {
    throw new Error("VAULT_KEY must be base64 of 32 bytes");
  }
  if (raw.length !== 32) throw new Error("VAULT_KEY must be base64 of 32 bytes");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
var aad = (plugin, name, version) => enc2.encode(`opensignoff-vault-v${version}
${plugin}
${name}`);
var VaultInputError = class extends Error {
};
var HIDDEN_IN_SECRET = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
var SECRET_HIDDEN_CHARS_MESSAGE = "This key contains a line break, tab or other hidden character, so it could never be sent. Copy the key again without spaces or line breaks around it and paste it again.";
function checkSecret(secret) {
  if (typeof secret !== "string" || secret === "" || secret.length > 8192) throw new VaultInputError("A key must be 1 to 8192 characters.");
  if (HIDDEN_IN_SECRET.test(secret)) throw new VaultInputError(SECRET_HIDDEN_CHARS_MESSAGE);
}
async function putSecret(env, plugin, name, secret, by) {
  checkSecret(secret);
  const key = await vaultKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(plugin, name, KEY_VERSION) }, key, enc2.encode(secret)));
  const db = await database(env);
  await db.prepare(
    "INSERT INTO vault (plugin, name, iv, ciphertext, key_version, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (plugin, name) DO UPDATE SET iv = excluded.iv, ciphertext = excluded.ciphertext, key_version = excluded.key_version, updated_at = excluded.updated_at, updated_by = excluded.updated_by"
  ).bind(plugin, name, b64(iv), b64(ct), KEY_VERSION, (/* @__PURE__ */ new Date()).toISOString(), by.userId).run();
}
async function readSecret(env, plugin, name) {
  const db = await database(env);
  const row = await db.prepare("SELECT iv, ciphertext, key_version FROM vault WHERE plugin = ? AND name = ?").bind(plugin, name).first();
  if (!row) return null;
  const key = await vaultKey(env);
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(row.iv), additionalData: aad(plugin, name, row.key_version) }, key, unb64(row.ciphertext));
    return new TextDecoder().decode(pt);
  } catch {
    throw new Error(`credential ${name} of plugin ${plugin} could not be decrypted`);
  }
}
async function deleteSecret(env, plugin, name) {
  const db = await database(env);
  return (await db.prepare("DELETE FROM vault WHERE plugin = ? AND name = ?").bind(plugin, name).run()).meta.changes > 0;
}
async function listSecrets(env, plugin) {
  const db = await database(env);
  const rows = (await db.prepare("SELECT name, updated_at, updated_by FROM vault WHERE plugin = ? ORDER BY name").bind(plugin).all()).results;
  return rows.map((r) => ({ name: r.name, updatedAt: r.updated_at, updatedBy: r.updated_by }));
}

// worker/kernel/gateway.ts
var DROPPED_HEADERS = /* @__PURE__ */ new Set(["authorization", "proxy-authorization", "cookie", "host", "x-test-original-host"]);
var HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$/;
var normalizeHost = (host) => host.toLowerCase().replace(/\.$/, "");
function hostAllowed(host, patterns) {
  const h = normalizeHost(host);
  return patterns.some((p) => {
    const pattern = normalizeHost(p);
    if (pattern.startsWith("*.")) return h.endsWith(pattern.slice(1)) && h.length > pattern.length - 1;
    return h === pattern;
  });
}
var credentialPlaceholder = (name) => `Bearer <credential ${name}>`;
function prepareRequest(plugin, http, req) {
  if (!http) throw new Error(`plugin ${plugin} declares no http hosts`);
  if (typeof req?.url !== "string") throw new Error("url must be a string");
  let url;
  try {
    url = new URL(req.url);
  } catch {
    throw new Error(`invalid url: ${req.url}`);
  }
  if (url.protocol !== "https:") throw new Error("only https URLs are allowed");
  if (url.port !== "") throw new Error("only the default https port is allowed");
  if (url.username !== "" || url.password !== "") throw new Error("URLs with user info are not allowed");
  url.hash = "";
  const host = normalizeHost(url.hostname);
  if (!hostAllowed(host, http.allowedHosts)) throw new Error(`host ${host} is not in the plugin's allowed hosts`);
  if (req.credential !== void 0) {
    const cred = (http.credentials ?? []).find((c) => c.name === req.credential);
    if (!cred) throw new Error(`credential ${req.credential} is not declared in the manifest`);
    if (!hostAllowed(host, cred.hosts)) throw new Error(`credential ${req.credential} may not be sent to ${host}`);
  }
  if (req.headers !== void 0 && (typeof req.headers !== "object" || req.headers === null || Array.isArray(req.headers))) throw new Error("headers must be an object");
  if (req.body !== void 0 && typeof req.body !== "string") throw new Error("body must be a string");
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    if (typeof v !== "string") throw new Error(`header ${k} must be a string`);
    if (!HEADER_NAME.test(k)) throw new Error(`header name ${JSON.stringify(k)} is not allowed`);
    if (/[\u0000-\u001f\u007f]/.test(v)) throw new Error(`header ${k} has a control character`);
    if (!DROPPED_HEADERS.has(k.toLowerCase())) headers.set(k, v);
  }
  if (req.credential !== void 0) headers.set("authorization", credentialPlaceholder(req.credential));
  const out = {};
  headers.forEach((v, k) => out[k] = v);
  return {
    url: url.toString(),
    method: req.method,
    headers: out,
    ...req.body !== void 0 ? { body: req.body } : {},
    ...req.credential !== void 0 ? { credential: req.credential } : {},
    host
  };
}
function testOrigin(env, host) {
  if (!testMode(env) || !env.TEST_HTTP_ORIGINS) return null;
  const map = JSON.parse(env.TEST_HTTP_ORIGINS);
  return Object.hasOwn(map, host) ? map[host] : null;
}
var GATEWAY_TIMEOUT_MS = 3e4;
function gatewayTimeoutMs(env) {
  if (testMode(env) && env.TEST_GATEWAY_TIMEOUT_MS) {
    const ms = Number(env.TEST_GATEWAY_TIMEOUT_MS);
    if (Number.isFinite(ms) && ms > 0) return Math.min(ms, GATEWAY_TIMEOUT_MS);
  }
  return GATEWAY_TIMEOUT_MS;
}
async function gatewayFetch(env, plugin, http, req, expected, timeoutMs = gatewayTimeoutMs(env)) {
  const { host, ...prepared } = prepareRequest(plugin, http, req);
  if (expected !== void 0 && JSON.stringify(prepared) !== JSON.stringify(expected)) throw new Error("the request no longer matches the approved request");
  const headers = new Headers(prepared.headers);
  if (prepared.credential !== void 0) {
    const secret = await readSecret(env, plugin, prepared.credential);
    if (secret === null) throw new Error(`credential ${prepared.credential} is not connected yet`);
    headers.set("authorization", `Bearer ${secret}`);
  }
  const url = new URL(prepared.url);
  let target = prepared.url;
  const local = testOrigin(env, host);
  if (local !== null) {
    target = `${local}${url.pathname}${url.search}`;
    headers.set("x-test-original-host", host);
  }
  const res = await fetch(target, { method: prepared.method, headers, body: prepared.body, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  const out = {};
  const text = await res.text();
  res.headers.forEach((v, k) => {
    if (k !== "set-cookie") out[k] = v;
  });
  return { status: res.status, headers: out, body: { kind: "untrusted_text", text, source: "http" } };
}

// worker/kernel/approval-view.ts
var shellLookups = () => ({ users: /* @__PURE__ */ new Map() });
async function pluginSummary(env, a, lookups) {
  lookups.plugins ??= installedPlugins(env);
  const entry = (await lookups.plugins).find((p) => p.name === a.plugin);
  if (entry) return { name: entry.name, displayName: entry.displayName, version: entry.version };
  const bundle = a.request.bundle;
  if (bundle?.["manifest.json"]) {
    try {
      const m = JSON.parse(bundle["manifest.json"]);
      return { name: a.plugin, displayName: m.displayName ?? a.plugin, version: m.version };
    } catch {
    }
  }
  return { name: a.plugin, displayName: a.plugin, version: "" };
}
async function personOf(env, userId, viewer, lookups) {
  let found = lookups.users.get(userId);
  if (!found) lookups.users.set(userId, found = getUser(env, userId));
  const u = await found;
  return { userId, email: u?.email ?? null, name: u?.name ?? null, role: u?.role ?? null, you: viewer?.id === userId, ...u?.disabled ? { disabled: true } : {} };
}
function pageSummary(a) {
  const page = a.request.page;
  return { kind: "page_publish_summary", url: page.url, path: page.path, title: page.title };
}
async function shellPeople(env, a, viewer, lookups) {
  return {
    plugin: await pluginSummary(env, a, lookups),
    requester: a.requestedBy ? await personOf(env, a.requestedBy.userId, viewer, lookups) : void 0,
    runner: a.runBy ? await personOf(env, a.runBy.userId, viewer, lookups) : void 0
  };
}

// worker/kernel/crm.ts
var CrmInputError = class extends Error {
};
var bad = (message) => {
  throw new CrmInputError(message);
};
var MAX_FUTURE_MS = 24 * 36e5;
var LIMITS = { name: 200, notes: 5e3, tag: 40, tags: 20, summary: 1e3, title: 200, data: 16384 };
function normalizePhone(phone) {
  if (typeof phone !== "string") return null;
  const p = phone.trim().replace(/[\s().-]/g, "");
  return /^\+?[0-9]{7,15}$/.test(p) ? p : null;
}
function optText(v, field, max) {
  if (v === void 0) return void 0;
  if (typeof v !== "string") return bad(`${field} must be a string`);
  if (v.length > max) return bad(`${field} must be at most ${max} characters`);
  return v;
}
function checkTags(v) {
  if (v === void 0) return void 0;
  if (!Array.isArray(v) || v.length > LIMITS.tags) return bad(`tags must be an array of at most ${LIMITS.tags} strings`);
  for (const t of v) if (typeof t !== "string" || t === "" || t.length > LIMITS.tag) bad(`each tag must be 1 to ${LIMITS.tag} characters`);
  return [...new Set(v)];
}
function checkTimestamp(v, field) {
  if (v === void 0) return void 0;
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(v) || Number.isNaN(Date.parse(v))) return bad(`${field} must be an ISO 8601 UTC timestamp`);
  return new Date(v).toISOString();
}
function checkLimit(v, dflt = 50) {
  if (v === void 0) return dflt;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 100) return bad("limit must be an integer from 1 to 100");
  return v;
}
var isPlainObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
var wrap = (text, source) => text === null ? null : { kind: "untrusted_text", text, source };
var toContact = (r) => ({
  id: r.id,
  name: wrap(r.name, "plugin"),
  email: r.email,
  phone: r.phone,
  notes: wrap(r.notes, "plugin"),
  tags: JSON.parse(r.tags),
  createdAt: r.created_at,
  updatedAt: r.updated_at
});
async function getContact(env, id) {
  if (typeof id !== "string") return bad("id must be a string");
  const db = await database(env);
  const row = await db.prepare("SELECT * FROM contacts WHERE id = ?").bind(id).first();
  return row ? toContact(row) : null;
}
var likeEscape = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
async function findContacts(env, query) {
  const q = query ?? {};
  if (!isPlainObject(q)) return bad("query must be an object");
  const where = [];
  const args = [];
  if (q.email !== void 0) {
    const e = normalizeEmail(q.email);
    if (!e) return [];
    where.push("email = ?"), args.push(e);
  }
  if (q.phone !== void 0) {
    const p = normalizePhone(q.phone);
    if (!p) return [];
    where.push("phone = ?"), args.push(p);
  }
  if (q.text !== void 0) {
    const t = optText(q.text, "text", 200);
    where.push("(name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\')"), args.push(`%${likeEscape(t)}%`, `%${likeEscape(t)}%`);
  }
  const limit = checkLimit(q.limit);
  const db = await database(env);
  const sql = `SELECT * FROM contacts ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC, id LIMIT ${limit}`;
  return (await db.prepare(sql).bind(...args).all()).results.map(toContact);
}
async function upsertContact(env, source, input, cause = null) {
  try {
    return await upsertContactOnce(env, source, input, cause);
  } catch (err) {
    if (err instanceof CrmInputError || !/UNIQUE/i.test(String(err))) throw err;
    return upsertContactOnce(env, source, input, cause);
  }
}
async function upsertContactOnce(env, source, input, cause) {
  if (!isPlainObject(input)) return bad("input must be an object");
  for (const k of Object.keys(input)) if (!["email", "phone", "name", "notes", "tags"].includes(k)) bad(`unknown field ${k}`);
  const email = input.email === void 0 ? void 0 : normalizeEmail(input.email) ?? bad("email is not a valid address");
  const phone = input.phone === void 0 ? void 0 : normalizePhone(input.phone) ?? bad("phone must be 7 to 15 digits, optionally starting with +");
  if (email === void 0 && phone === void 0) bad("a contact needs an email or a phone");
  const name = optText(input.name, "name", LIMITS.name);
  const notes = optText(input.notes, "notes", LIMITS.notes);
  const tags = checkTags(input.tags);
  const db = await database(env);
  const byEmail = email ? await db.prepare("SELECT * FROM contacts WHERE email = ?").bind(email).first() : null;
  const byPhone = phone ? await db.prepare("SELECT * FROM contacts WHERE phone = ?").bind(phone).first() : null;
  const existing = byEmail ?? byPhone;
  if (existing && byEmail && byPhone && byEmail.id !== byPhone.id) bad("the email and the phone belong to two different contacts");
  const now = (/* @__PURE__ */ new Date()).toISOString();
  if (!existing) {
    const id = crypto.randomUUID();
    await db.prepare("INSERT INTO contacts (id, name, email, phone, notes, tags, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(id, name ?? null, email ?? null, phone ?? null, notes ?? null, JSON.stringify(tags ?? []), source, now, now).run();
    await emitCoreEvent(env, "crm.contact.created", { contactId: id, by: source }, source, cause);
    return { contact: await getContact(env, id), created: true };
  }
  const mergedTags = [.../* @__PURE__ */ new Set([...JSON.parse(existing.tags), ...tags ?? []])].slice(0, LIMITS.tags * 2);
  const next = { name: name ?? existing.name, email: email ?? existing.email, phone: phone ?? existing.phone, notes: notes ?? existing.notes, tags: JSON.stringify(mergedTags) };
  const changed = next.name !== existing.name || next.email !== existing.email || next.phone !== existing.phone || next.notes !== existing.notes || next.tags !== existing.tags;
  if (!changed) return { contact: toContact(existing), created: false };
  await db.prepare("UPDATE contacts SET name = ?, email = ?, phone = ?, notes = ?, tags = ?, updated_at = ? WHERE id = ?").bind(next.name, next.email, next.phone, next.notes, next.tags, now, existing.id).run();
  await emitCoreEvent(env, "crm.contact.updated", { contactId: existing.id, by: source }, source, cause);
  return { contact: await getContact(env, existing.id), created: false };
}
async function publicFormContact(env, plugin, input) {
  try {
    return await publicFormContactOnce(env, plugin, input);
  } catch (err) {
    if (err instanceof CrmInputError || !/UNIQUE/i.test(String(err))) throw err;
    return publicFormContactOnce(env, plugin, input);
  }
}
async function publicFormContactOnce(env, plugin, input) {
  const email = input.email === void 0 ? void 0 : normalizeEmail(input.email) ?? bad("email is not a valid address");
  const phone = input.phone === void 0 ? void 0 : normalizePhone(input.phone) ?? bad("phone must be 7 to 15 digits, optionally starting with +");
  if (email === void 0 && phone === void 0) bad("a contact needs an email or a phone");
  const name = input.name === void 0 || input.name.trim() === "" ? void 0 : optText(input.name, "name", LIMITS.name);
  const tags = checkTags([...input.tags]) ?? [];
  const db = await database(env);
  const byEmail = email ? await db.prepare("SELECT * FROM contacts WHERE email = ?").bind(email).first() : null;
  const byPhone = phone ? await db.prepare("SELECT * FROM contacts WHERE phone = ?").bind(phone).first() : null;
  const existing = byEmail ?? byPhone;
  const now = (/* @__PURE__ */ new Date()).toISOString();
  if (!existing) {
    const id = crypto.randomUUID();
    await db.prepare("INSERT INTO contacts (id, name, email, phone, notes, tags, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)").bind(id, name ?? null, email ?? null, phone ?? null, JSON.stringify(tags), plugin, now, now).run();
    await emitCoreEvent(env, "crm.contact.created", { contactId: id, by: plugin }, plugin, null);
    return { contactId: id, created: true, differences: [] };
  }
  const differences = [];
  if (email !== void 0 && email !== existing.email) {
    differences.push({ field: "email", submitted: email, stored: existing.email, note: existing.email ? `submitted email ${email}, stored email ${existing.email}` : `submitted email ${email}, not added to the contact` });
  }
  if (phone !== void 0 && phone !== existing.phone) {
    const other = byPhone && byPhone.id !== existing.id ? " (it belongs to another contact)" : "";
    differences.push({ field: "phone", submitted: phone, stored: existing.phone, note: existing.phone ? `submitted phone ${phone}${other}, stored phone ${existing.phone}` : `submitted phone ${phone}${other}, not added to the contact` });
  }
  const storedName = existing.name !== null && existing.name.trim() !== "" ? existing.name : null;
  if (name !== void 0 && storedName !== null && name !== storedName) differences.push({ field: "name", submitted: name, stored: storedName, note: `submitted name ${name}, stored name ${storedName}` });
  const nextName = storedName === null && name !== void 0 ? name : existing.name;
  const mergedTags = JSON.stringify([.../* @__PURE__ */ new Set([...JSON.parse(existing.tags), ...tags])].slice(0, LIMITS.tags * 2));
  if (nextName !== existing.name || mergedTags !== existing.tags) {
    await db.prepare("UPDATE contacts SET name = ?, tags = ?, updated_at = ? WHERE id = ?").bind(nextName, mergedTags, now, existing.id).run();
    await emitCoreEvent(env, "crm.contact.updated", { contactId: existing.id, by: plugin }, plugin, null);
  }
  return { contactId: existing.id, created: false, differences };
}
var toHistory = (r) => {
  const from = r.origin === "form" ? "form" : r.source === "core" ? "event" : "plugin";
  return {
    id: r.id,
    contactId: r.contact_id,
    source: r.source,
    kind: r.kind,
    summary: { kind: "untrusted_text", text: r.summary, source: from },
    data: r.data === null ? null : { kind: "untrusted_data", value: JSON.parse(r.data), source: r.origin === "form" ? "form" : "plugin" },
    at: r.at
  };
};
async function appendHistory(env, source, contactId, entry, cause = null, origin = null) {
  if (typeof contactId !== "string") return bad("contactId must be a string");
  if (!isPlainObject(entry)) return bad("entry must be an object");
  for (const k of Object.keys(entry)) if (!["kind", "summary", "data", "at"].includes(k)) bad(`unknown field ${k}`);
  if (typeof entry.kind !== "string" || !/^[a-z][a-z0-9_-]{0,39}(\.[a-z][a-z0-9_-]{0,39}){0,3}$/.test(entry.kind)) bad("kind must be a short machine label such as salon.visit");
  if (typeof entry.summary !== "string" || entry.summary === "" || entry.summary.length > LIMITS.summary) bad(`summary must be 1 to ${LIMITS.summary} characters`);
  if (entry.data !== void 0 && !isPlainObject(entry.data)) bad("data must be an object");
  const data = entry.data === void 0 ? null : JSON.stringify(entry.data);
  if (data !== null && data.length > LIMITS.data) bad(`data must be at most ${LIMITS.data} characters as JSON`);
  const at = checkTimestamp(entry.at, "at") ?? (/* @__PURE__ */ new Date()).toISOString();
  if (Date.parse(at) > Date.now() + MAX_FUTURE_MS) bad("at must not be more than one day in the future");
  const db = await database(env);
  if (!await db.prepare("SELECT 1 FROM contacts WHERE id = ?").bind(contactId).first()) bad(`contact ${contactId} does not exist`);
  const id = crypto.randomUUID();
  await db.prepare("INSERT INTO timeline (id, contact_id, source, kind, summary, data, at, seq, origin) VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM timeline), ?)").bind(id, contactId, source, entry.kind, entry.summary, data, at, origin).run();
  const row = await db.prepare("SELECT * FROM timeline WHERE id = ?").bind(id).first();
  await emitCoreEvent(env, "crm.timeline.appended", { contactId, entryId: id, kind: entry.kind, by: source }, source === "core" ? null : source, cause);
  return toHistory(row);
}
async function getHistory(env, contactId, options) {
  if (typeof contactId !== "string") return bad("contactId must be a string");
  const o = options ?? {};
  if (!isPlainObject(o)) return bad("options must be an object");
  const limit = checkLimit(o.limit);
  const before2 = checkTimestamp(o.before, "before");
  const db = await database(env);
  const rows = before2 ? await db.prepare(`SELECT * FROM timeline WHERE contact_id = ? AND at < ? ORDER BY at DESC, seq DESC LIMIT ${limit}`).bind(contactId, before2).all() : await db.prepare(`SELECT * FROM timeline WHERE contact_id = ? ORDER BY at DESC, seq DESC LIMIT ${limit}`).bind(contactId).all();
  return rows.results.map(toHistory);
}
var toDeal = (r) => ({
  id: r.id,
  contactId: r.contact_id,
  title: { kind: "untrusted_text", text: r.title, source: "plugin" },
  stage: r.stage,
  amount: r.amount,
  currency: r.currency,
  updatedAt: r.updated_at
});
async function getDeal(env, id) {
  if (typeof id !== "string") return bad("id must be a string");
  const db = await database(env);
  const row = await db.prepare("SELECT * FROM deals WHERE id = ?").bind(id).first();
  return row ? toDeal(row) : null;
}
async function findDeals(env, query) {
  const q = query ?? {};
  if (!isPlainObject(q)) return bad("query must be an object");
  const where = [];
  const args = [];
  if (q.contactId !== void 0) where.push("contact_id = ?"), args.push(optText(q.contactId, "contactId", 100));
  if (q.stage !== void 0) where.push("stage = ?"), args.push(optText(q.stage, "stage", 40));
  const limit = checkLimit(q.limit);
  const db = await database(env);
  const sql = `SELECT * FROM deals ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC, id LIMIT ${limit}`;
  return (await db.prepare(sql).bind(...args).all()).results.map(toDeal);
}
async function upsertDeal(env, source, input, cause = null) {
  if (!isPlainObject(input)) return bad("input must be an object");
  for (const k of Object.keys(input)) if (!["id", "contactId", "title", "stage", "amount", "currency"].includes(k)) bad(`unknown field ${k}`);
  if (typeof input.contactId !== "string") bad("contactId must be a string");
  if (typeof input.title !== "string" || input.title === "" || input.title.length > LIMITS.title) bad(`title must be 1 to ${LIMITS.title} characters`);
  if (typeof input.stage !== "string" || !/^[a-z][a-z0-9_-]{0,39}$/.test(input.stage)) bad("stage must be a short label: lowercase letters, digits, - and _");
  if (input.amount !== void 0 && (!Number.isSafeInteger(input.amount) || input.amount < 0)) bad("amount must be a whole number of minor units (for example cents), 0 or more");
  if (input.currency !== void 0 && (typeof input.currency !== "string" || !/^[A-Z]{3}$/.test(input.currency))) bad("currency must be a three-letter ISO 4217 code");
  const db = await database(env);
  if (!await db.prepare("SELECT 1 FROM contacts WHERE id = ?").bind(input.contactId).first()) bad(`contact ${input.contactId} does not exist`);
  const now = (/* @__PURE__ */ new Date()).toISOString();
  if (input.id === void 0) {
    const id = crypto.randomUUID();
    await db.prepare("INSERT INTO deals (id, contact_id, title, stage, amount, currency, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(id, input.contactId, input.title, input.stage, input.amount ?? null, input.currency ?? null, source, now, now).run();
    await emitCoreEvent(env, "crm.deal.created", { dealId: id, contactId: input.contactId, by: source }, source, cause);
    return { deal: await getDeal(env, id), created: true, stageChanged: false };
  }
  if (typeof input.id !== "string") bad("id must be a string");
  const old = await db.prepare("SELECT * FROM deals WHERE id = ?").bind(input.id).first();
  if (!old) return bad(`deal ${input.id} does not exist`);
  await db.prepare("UPDATE deals SET contact_id = ?, title = ?, stage = ?, amount = ?, currency = ?, updated_at = ? WHERE id = ?").bind(input.contactId, input.title, input.stage, input.amount ?? old.amount, input.currency ?? old.currency, now, input.id).run();
  const stageChanged = old.stage !== input.stage;
  const amountChanged = input.amount !== void 0 && input.amount !== old.amount;
  if (stageChanged || amountChanged) await emitCoreEvent(env, "crm.deal.updated", { dealId: input.id, contactId: input.contactId, stageChanged, amountChanged, by: source }, source, cause);
  return { deal: await getDeal(env, input.id), created: false, stageChanged };
}

// opensignoff-release:no-test-core.ts
var fakeCoreOn = (_env) => false;
function fakeCore(_env) {
  throw new Error("not in this build");
}

// worker/kernel/notify.ts
async function prepareContactMessage(env, message) {
  if (typeof message !== "object" || message === null) throw new NotifyInputError("message must be an object");
  for (const k of Object.keys(message)) if (!["contactId", "channel", "subject", "body"].includes(k)) throw new NotifyInputError(`unknown field ${k}`);
  if (typeof message.contactId !== "string" || typeof message.body !== "string" || !["email", "sms"].includes(message.channel)) {
    throw new NotifyInputError("a contact message needs contactId, channel (email or sms) and body");
  }
  if (message.body === "" || message.body.length > 1e4) throw new NotifyInputError("body must be 1 to 10000 characters");
  if (message.subject !== void 0 && (typeof message.subject !== "string" || message.subject.length > 200)) throw new NotifyInputError("subject must be at most 200 characters");
  if (message.channel === "sms" && message.subject !== void 0) throw new NotifyInputError("an sms has no subject");
  const contact2 = await getContact(env, message.contactId);
  if (!contact2) throw new NotifyInputError(`contact ${message.contactId} does not exist`);
  if (message.channel === "email" && !contact2.email) throw new NotifyInputError("this contact has no email address");
  if (message.channel === "sms" && !contact2.phone) throw new NotifyInputError("this contact has no phone number");
  const exact = { contactId: message.contactId, channel: message.channel, body: message.body, ...message.subject !== void 0 ? { subject: message.subject } : {} };
  return { message: exact, recipient: { contactId: contact2.id, name: contact2.name?.text ?? null, email: contact2.email, phone: contact2.phone } };
}
var testChannel = (env, channel) => ({
  name: `test-${channel}`,
  async send(to, message, ref) {
    if (await fakeCore(env).channelFails()) return { ok: false, error: "the test channel refused the message" };
    const seq = await fakeCore(env).record(ref.plugin, "OUTBOUND", "send", [{ to, channel, approvalId: ref.approvalId, message }]);
    return { ok: true, providerRef: `test-${seq}` };
  }
});
function outboundChannel(env, channel) {
  if (fakeCoreOn(env)) return testChannel(env, channel);
  return null;
}
var noChannelReason = (channel) => `No ${channel === "sms" ? "text message (SMS)" : "email"} channel is connected yet, so nothing was sent.`;
async function deliverContactMessage(env, plugin, approvalId, stored) {
  const { message, recipient } = stored;
  const contact2 = await getContact(env, recipient.contactId);
  if (!contact2) throw new Error("the contact no longer exists; nothing was sent");
  const to = message.channel === "email" ? recipient.email : recipient.phone;
  const now = message.channel === "email" ? contact2.email : contact2.phone;
  if (!to || to !== now) throw new Error(`the contact's ${message.channel === "email" ? "email address" : "phone number"} changed after this was approved; nothing was sent`);
  const ch = outboundChannel(env, message.channel);
  if (!ch) return { ok: false, error: `no ${message.channel} channel is configured; nothing was sent`, reason: noChannelReason(message.channel) };
  const sent = await ch.send(to, message, { approvalId, plugin });
  if (!sent.ok) return { ok: false, error: sent.error };
  await appendHistory(env, "core", recipient.contactId, {
    kind: "message.sent",
    summary: `Sent via ${ch.name} to ${to}, approved in ${approvalId}`,
    data: { channel: ch.name, plugin, approvalId, providerRef: sent.providerRef }
  });
  return { ok: true, channel: ch.name, providerRef: sent.providerRef };
}

// src/shell/visible.ts
var LS = String.fromCharCode(8232);
var PS = String.fromCharCode(8233);
var HIDDEN = new RegExp(`[\\p{Cc}\\p{Cf}${LS}${PS}\uFE00-\uFE0F\u{E0100}-\u{E01EF}]`, "gu");
var ZWJ = 8205;
var VS16 = 65039;
var KEYCAP = 8419;
var MAX_JOINERS = 10;
var PICTO = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}]$/u;
var EMOJI_ALONE = /^[\p{Emoji_Presentation}\p{Emoji_Modifier_Base}\p{Emoji_Modifier}]$/u;
var KEYCAP_BASE = /^[0-9#*]$/;
function before(s, i) {
  const lo = s.charCodeAt(i - 1);
  if (i >= 2 && lo >= 56320 && lo <= 57343) {
    const hi = s.charCodeAt(i - 2);
    if (hi >= 55296 && hi <= 56319) return s.codePointAt(i - 2);
  }
  return i >= 1 ? lo : void 0;
}
function isPicto(cp) {
  return cp !== void 0 && PICTO.test(String.fromCodePoint(cp));
}
function isEmojiSide(cp, withVs16) {
  if (cp === void 0) return false;
  if (EMOJI_ALONE.test(String.fromCodePoint(cp))) return true;
  return withVs16 && isPicto(cp);
}
function len(cp) {
  return cp > 65535 ? 2 : 1;
}
function chainLength(s, i) {
  let n = 1;
  let pos = i;
  for (; ; ) {
    const cp = before(s, pos);
    if (cp === void 0) return n;
    if (cp === ZWJ) n++;
    else if (cp !== VS16 && !isPicto(cp)) return n;
    if (n > MAX_JOINERS) return n;
    pos -= len(cp);
  }
}
function inEmoji(s, i) {
  const prev = before(s, i);
  const left = prev === VS16 ? isEmojiSide(before(s, i - 1), true) : isEmojiSide(prev, false);
  if (!left) return false;
  const next = s.codePointAt(i + 1);
  if (!isEmojiSide(next, next !== void 0 && s.codePointAt(i + 1 + len(next)) === VS16)) return false;
  return chainLength(s, i) <= MAX_JOINERS;
}
function vsOk(ch, s, i) {
  const prev = before(s, i);
  if (isPicto(prev)) return true;
  return ch.codePointAt(0) === VS16 && prev !== void 0 && KEYCAP_BASE.test(String.fromCodePoint(prev)) && s.codePointAt(i + 1) === KEYCAP;
}
function counts(ch, newlines, s, i) {
  if (ch === "	" || ch === "\n" && newlines) return false;
  const cp = ch.codePointAt(0);
  if (cp === ZWJ) return !inEmoji(s, i);
  if (cp >= 65024 && cp <= 65039 || cp >= 917760 && cp <= 917999) return !vsOk(ch, s, i);
  return true;
}
function marker(ch) {
  return `<U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}>`;
}
function hiddenChars(s, opts = {}) {
  const keepNewlines = opts.newlines !== false;
  const t = s.replace(/\r\n/g, "\n");
  return [...t.matchAll(HIDDEN)].filter((m) => counts(m[0], keepNewlines, t, m.index)).map((m) => marker(m[0]));
}
function reveal(s, opts = {}) {
  const keepNewlines = opts.newlines !== false;
  return s.replace(/\r\n/g, "\n").replace(HIDDEN, (ch, i, t) => counts(ch, keepNewlines, t, i) ? marker(ch) : ch);
}
function hiddenPositions(s, opts = {}) {
  const keepNewlines = opts.newlines !== false;
  const t = s.replace(/\r\n/g, "\n");
  const out = [];
  let line = 1;
  let lineStart = 0;
  let scanned = 0;
  for (const m of t.matchAll(HIDDEN)) {
    if (!counts(m[0], keepNewlines, t, m.index)) continue;
    for (let i = scanned; i < m.index; i++) if (t.charCodeAt(i) === 10) line++, lineStart = i + 1;
    scanned = m.index;
    out.push({ index: m.index, line, column: m.index - lineStart + 1, marker: marker(m[0]) });
  }
  return out;
}

// worker/kernel/page-sanitizer.ts
var PAGE_LIMITS = {
  fragmentBytes: 200 * 1024,
  elements: 5e3,
  depth: 64,
  cssBytes: 50 * 1024,
  titleChars: 200,
  descriptionChars: 500,
  problems: 50,
  // Distinct links, images and forms on one page (security review of #94).
  // The sign-off lists each one, and the kernel looks each up in the store,
  // so a page cannot ask for an unbounded number of lookups.
  links: 200,
  images: 50,
  forms: 10
};
var ASSET_PATH = "/_os/a/";
var ASSET_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
var FORM_ID = /^[a-z][a-z0-9-]{0,39}$/;
var NAME_TOKEN = /^[A-Za-z0-9_-]+$/;
var VOID = /* @__PURE__ */ new Set(["br", "hr", "img"]);
var PHRASING = /* @__PURE__ */ new Set(["a", "strong", "em", "b", "i", "u", "s", "small", "mark", "sub", "sup", "abbr", "q", "cite", "code", "br", "img", "span", "time"]);
var PHRASING_ONLY = /* @__PURE__ */ new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "pre", "summary", ...[...PHRASING].filter((t) => t !== "a")]);
var FLOW = /* @__PURE__ */ new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "hr",
  "blockquote",
  "pre",
  "ul",
  "ol",
  "dl",
  "figure",
  "table",
  "section",
  "article",
  "header",
  "footer",
  "nav",
  "main",
  "aside",
  "div",
  "details",
  "address",
  "os-form"
]);
var STRUCTURAL = /* @__PURE__ */ new Set(["li", "dt", "dd", "figcaption", "caption", "thead", "tbody", "tfoot", "tr", "th", "td", "summary"]);
var ALLOWED_ELEMENTS = /* @__PURE__ */ new Set([...PHRASING, ...FLOW, ...STRUCTURAL]);
var PARENTS = {
  li: ["ul", "ol"],
  dt: ["dl"],
  dd: ["dl"],
  caption: ["table"],
  thead: ["table"],
  tbody: ["table"],
  tfoot: ["table"],
  tr: ["thead", "tbody", "tfoot"],
  th: ["tr"],
  td: ["tr"],
  summary: ["details"],
  figcaption: ["figure"]
};
var ONLY_CHILDREN = {
  ul: ["li"],
  ol: ["li"],
  dl: ["dt", "dd"],
  table: ["caption", "thead", "tbody", "tfoot"],
  thead: ["tr"],
  tbody: ["tr"],
  tfoot: ["tr"],
  tr: ["th", "td"]
};
var GLOBAL_ATTRS = /* @__PURE__ */ new Set(["class", "id", "lang", "dir", "title"]);
var ELEMENT_ATTRS = {
  a: ["href"],
  img: ["src", "alt", "width", "height"],
  td: ["colspan", "rowspan"],
  th: ["colspan", "rowspan", "scope"],
  time: ["datetime"],
  details: ["open"]
};
var LATIN1 = "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml";
var NAMED = {
  ...Object.fromEntries(LATIN1.split(" ").map((name, i) => [name, String.fromCharCode(160 + i)])),
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  trade: "\u2122",
  hellip: "\u2026",
  mdash: "\u2014",
  ndash: "\u2013",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201C",
  rdquo: "\u201D",
  bull: "\u2022",
  euro: "\u20AC",
  sol: "/",
  bsol: "\\",
  colon: ":",
  Tab: "	",
  NewLine: "\n",
  period: ".",
  comma: ",",
  excl: "!",
  num: "#",
  lpar: "(",
  rpar: ")",
  percnt: "%",
  ast: "*",
  plus: "+",
  equals: "=",
  quest: "?",
  commat: "@",
  dollar: "$",
  larr: "\u2190",
  rarr: "\u2192",
  uarr: "\u2191",
  darr: "\u2193",
  check: "\u2713"
};
var Problems = class {
  list = [];
  add(code, message, where) {
    if (this.list.length < PAGE_LIMITS.problems) this.list.push({ code, message, where });
  }
  get full() {
    return this.list.length >= PAGE_LIMITS.problems;
  }
};
function locator(text, prefix = "") {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return (at) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = lo + hi + 1 >> 1;
      if (starts[mid] <= at) lo = mid;
      else hi = mid - 1;
    }
    return `${prefix}line ${lo + 1}, column ${at - starts[lo] + 1}`;
  };
}
var CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
function utf8Length(s) {
  return new TextEncoder().encode(s).length;
}
function decode(raw, problems, where, base) {
  if (!raw.includes("&")) return raw;
  let out = "";
  let ok = true;
  for (let i = 0; i < raw.length; ) {
    if (problems.full) return null;
    const c = raw[i];
    if (c !== "&") {
      out += c;
      i++;
      continue;
    }
    const next = raw[i + 1] ?? "";
    if (!/[A-Za-z0-9#]/.test(next)) {
      out += "&";
      i++;
      continue;
    }
    const m = /^&(#[xX][0-9A-Fa-f]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{0,31});/.exec(raw.slice(i, i + 40));
    if (!m) {
      problems.add("page.entity", "A character reference must be `&name;`, `&#123;` or `&#x7b;` with its semicolon. Write a bare `&` as `&amp;`, also inside link URLs such as `?a=1&amp;b=2`.", where(base + i));
      ok = false;
      i++;
      continue;
    }
    const ref = m[1];
    let ch;
    if (ref[0] === "#") {
      const n = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      const allowed = n === 9 || n === 10 || n >= 32 && n < 127 || n > 159 && n <= 1114111 && !(n >= 55296 && n <= 57343);
      if (allowed) ch = String.fromCodePoint(n);
      else {
        problems.add("page.entity", `The character reference &${ref}; is a control character, a surrogate or out of range.`, where(base + i));
        ok = false;
      }
    } else if (Object.hasOwn(NAMED, ref)) ch = NAMED[ref];
    else {
      problems.add("page.entity", `Unknown character reference &${ref};. Write the character itself, or a numeric reference such as &#x2014;.`, where(base + i));
      ok = false;
    }
    if (ch !== void 0) out += ch;
    i += m[0].length;
  }
  return ok ? out : null;
}
var ATTR_VALUE_ONLY_NAME = /^[a-z][a-z0-9-]*$/;
var MAX_ATTRIBUTES = 16;
var TAG_OPEN = /<(\/?)([A-Za-z][A-Za-z0-9-]*)/y;
var END_TAG_REST = /[\t\n\f ]*>/y;
var SPACE = /[\t\n\f ]*/y;
var ATTRIBUTE = /([A-Za-z][A-Za-z0-9-]*)(?:[\t\n\f ]*=[\t\n\f ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f "'=<>`]+)))?/y;
var matchAt = (re, src, i) => {
  re.lastIndex = i;
  return re.exec(src);
};
function parseFragment(src, ctx) {
  const { problems, where } = ctx;
  const root = { tag: "#root", attrs: [], children: [], at: 0 };
  const stack = [root];
  let elements = 0;
  let i = 0;
  let text = "";
  let textAt = 0;
  let afterPre = false;
  const flushText = () => {
    if (text === "") return;
    const decoded = decode(text, problems, where, textAt);
    if (decoded !== null) addText(decoded, textAt);
    text = "";
  };
  const addText = (t, at) => {
    const parent = stack[stack.length - 1];
    if (ONLY_CHILDREN[parent.tag] && /[^\t\n\f\r ]/.test(t)) {
      problems.add("page.nesting", `Text cannot stand directly inside <${parent.tag}>; a browser would move it.`, where(at));
      return;
    }
    if (parent.tag === "os-form") {
      problems.add("page.nesting", "<os-form> must be empty: the kernel writes the form.", where(at));
      return;
    }
    const last = parent.children[parent.children.length - 1];
    if (typeof last === "string") parent.children[parent.children.length - 1] = last + t;
    else parent.children.push(t);
  };
  while (i < src.length && !problems.full) {
    const c = src[i];
    if (c !== "<") {
      if (text === "") textAt = i;
      if (afterPre && c === "\n") {
        afterPre = false;
        i++;
        continue;
      }
      afterPre = false;
      text += c;
      i++;
      continue;
    }
    afterPre = false;
    const at = i;
    const rest = src.slice(i, i + 16);
    if (rest.startsWith("<!--")) {
      problems.add("page.comment", "Comments are not allowed in page HTML.", where(at));
      const end = src.indexOf("-->", i + 4);
      i = end < 0 ? src.length : end + 3;
      continue;
    }
    if (/^<!doctype/i.test(rest)) {
      problems.add("page.doctype", "A doctype is not allowed: the kernel writes the document around the fragment.", where(at));
      const end = src.indexOf(">", i);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    if (rest.startsWith("<!") || rest.startsWith("<?")) {
      problems.add("page.markup", "Markup declarations, CDATA sections and processing instructions are not allowed.", where(at));
      const end = src.indexOf(">", i);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    const tag = matchAt(TAG_OPEN, src, i);
    if (!tag) {
      problems.add("page.markup", "A `<` that does not start a tag must be written `&lt;`.", where(at));
      i++;
      continue;
    }
    flushText();
    const closing = tag[1] === "/";
    const name = tag[2].toLowerCase();
    i += tag[0].length;
    if (closing) {
      const m = matchAt(END_TAG_REST, src, i);
      if (!m) {
        problems.add("page.markup", `The end tag </${name}> is malformed: it takes no attributes and ends with \`>\`.`, where(at));
        const end = src.indexOf(">", i);
        i = end < 0 ? src.length : end + 1;
        continue;
      }
      i += m[0].length;
      const top = stack[stack.length - 1];
      if (VOID.has(name)) {
        problems.add("page.markup", `<${name}> has no end tag.`, where(at));
      } else if (top.tag !== name) {
        let open = stack.length - 1;
        while (open > 0 && stack[open].tag !== name) open--;
        if (open <= 0) problems.add("page.mismatch", `</${name}> has no matching open <${name}>.`, where(at));
        else {
          problems.add("page.mismatch", `</${name}> closes <${name}> while <${top.tag}> (opened at ${where(top.at)}) is still open. Close elements in order.`, where(at));
          stack.length = open;
        }
      } else stack.pop();
      continue;
    }
    const attrs = [];
    let selfClosing = false;
    let bad3 = false;
    for (; ; ) {
      if (problems.full || attrs.length > MAX_ATTRIBUTES) {
        if (!problems.full) problems.add("page.attribute", `<${name}> has more attributes than any element allows.`, where(at));
        bad3 = true;
        break;
      }
      const ws = matchAt(SPACE, src, i)[0];
      i += ws.length;
      if (src.startsWith("/>", i)) {
        selfClosing = true;
        i += 2;
        break;
      }
      if (src[i] === ">") {
        i++;
        break;
      }
      if (i >= src.length) {
        problems.add("page.markup", `The start tag <${name}> is not closed with \`>\`.`, where(at));
        bad3 = true;
        break;
      }
      const a = matchAt(ATTRIBUTE, src, i);
      if (!a || ws === "") {
        problems.add("page.markup", `The start tag <${name}> is malformed: attributes are \`name="value"\`, separated by spaces.`, where(i));
        bad3 = true;
        const end = src.indexOf(">", i);
        i = end < 0 ? src.length : end + 1;
        break;
      }
      attrs.push([a[1].toLowerCase(), a[2] ?? a[3] ?? a[4] ?? "", i]);
      i += a[0].length;
    }
    if (bad3) continue;
    if (++elements > PAGE_LIMITS.elements) {
      problems.add("page.too-many-elements", `A page can have at most ${PAGE_LIMITS.elements} elements.`, where(at));
      break;
    }
    const parent = stack[stack.length - 1];
    const el = { tag: name, attrs: [], children: [], at };
    let allowed = ALLOWED_ELEMENTS.has(name);
    if (!allowed) problems.add("page.element", `<${name}> is not allowed on a public page.`, where(at));
    if (selfClosing && !VOID.has(name)) {
      problems.add("page.markup", `<${name}/> is not allowed: only <br>, <hr> and <img> may end with \`/>\`. Close it with </${name}>.`, where(at));
    }
    if (allowed) checkPlacement(name, stack, ctx, at);
    checkAttributes(el, attrs, ctx);
    parent.children.push(el);
    if (!VOID.has(name) && !selfClosing) {
      if (stack.length > PAGE_LIMITS.depth) {
        problems.add("page.too-deep", `Elements can be nested at most ${PAGE_LIMITS.depth} levels deep.`, where(at));
        break;
      }
      stack.push(el);
      if (name === "pre") afterPre = true;
    }
  }
  flushText();
  for (let k = stack.length - 1; k > 0; k--) problems.add("page.unclosed", `<${stack[k].tag}> is never closed.`, where(stack[k].at));
  return root;
}
function checkPlacement(name, stack, ctx, at) {
  const { problems, where } = ctx;
  const parent = stack[stack.length - 1];
  const only2 = ONLY_CHILDREN[parent.tag];
  if (only2 && !only2.includes(name)) {
    if (parent.tag === "table" && name === "tr") {
      problems.add("page.nesting", "A <tr> cannot stand directly inside <table>: wrap the rows in <tbody> (or <thead> and <tfoot>).", where(at));
      return;
    }
    problems.add("page.nesting", `<${parent.tag}> can contain only ${only2.map((t) => `<${t}>`).join(", ")}; a browser would move <${name}>.`, where(at));
    return;
  }
  const parents = PARENTS[name];
  if (parents && !parents.includes(parent.tag)) {
    problems.add("page.nesting", `<${name}> must be directly inside ${parents.map((t) => `<${t}>`).join(" or ")}.`, where(at));
    return;
  }
  if (parent.tag === "os-form") {
    problems.add("page.nesting", "<os-form> must be empty: the kernel writes the form.", where(at));
    return;
  }
  const phrasingOnly = stack.find((e) => PHRASING_ONLY.has(e.tag));
  if (phrasingOnly && !PHRASING.has(name)) {
    problems.add("page.nesting", `<${name}> cannot be inside <${phrasingOnly.tag}>: a browser would end the <${phrasingOnly.tag}> early. Only text-level elements go there.`, where(at));
    return;
  }
  if (name === "a" && stack.some((e) => e.tag === "a")) problems.add("page.nesting", "A link cannot be inside another link.", where(at));
  if (name === "os-form" && stack.some((e) => e.tag === "a")) problems.add("page.nesting", "<os-form> cannot be inside a link.", where(at));
}
function checkAttributes(el, attrs, ctx) {
  const { problems, where } = ctx;
  const seen = /* @__PURE__ */ new Set();
  const allowedHere = (n) => el.tag === "os-form" ? n === "ref" : GLOBAL_ATTRS.has(n) || (ELEMENT_ATTRS[el.tag] ?? []).includes(n);
  for (const [name, raw, at] of attrs) {
    if (problems.full) return;
    if (seen.has(name)) {
      problems.add("page.attribute", `The attribute ${name} appears twice on <${el.tag}>.`, where(at));
      continue;
    }
    seen.add(name);
    if (!ATTR_VALUE_ONLY_NAME.test(name) || !allowedHere(name)) {
      problems.add("page.attribute", `The attribute ${name} is not allowed on <${el.tag}>.`, where(at));
      continue;
    }
    const value = decode(raw, problems, where, at);
    if (value === null) continue;
    if (CONTROL.test(value.replace(/[\t\n]/g, ""))) {
      problems.add("page.attribute", `The attribute ${name} holds a control character.`, where(at));
      continue;
    }
    const v = attributeValue(el, name, value, ctx, at);
    if (v !== null) el.attrs.push([name, v]);
  }
  if (el.tag === "img" && !seen.has("src")) problems.add("page.attribute", '<img> needs src="asset:<assetId>".', where(el.at));
  if (el.tag === "os-form" && !seen.has("ref")) problems.add("page.attribute", '<os-form> needs ref="<formId>".', where(el.at));
}
function attributeValue(el, name, value, ctx, at) {
  const { problems, where } = ctx;
  switch (name) {
    case "class": {
      const tokens = value.split(/[\t\n\f ]+/).filter(Boolean);
      if (tokens.length === 0 || !tokens.every((t) => NAME_TOKEN.test(t))) {
        problems.add("page.class", "A class is letters, digits, `-` and `_`, separated by spaces.", where(at));
        return null;
      }
      if (tokens.some((t) => t.toLowerCase().startsWith("os-"))) {
        problems.add("page.class", "Classes starting with `os-` are reserved for the kernel.", where(at));
        return null;
      }
      return tokens.join(" ");
    }
    case "id":
      if (!NAME_TOKEN.test(value)) {
        problems.add("page.id", "An id is letters, digits, `-` and `_`.", where(at));
        return null;
      }
      if (value.toLowerCase().startsWith("os-")) {
        problems.add("page.id", "Ids starting with `os-` are reserved for the kernel.", where(at));
        return null;
      }
      return value;
    case "open":
      if (value !== "" && value.toLowerCase() !== "open") {
        problems.add("page.attribute", "open takes no value.", where(at));
        return null;
      }
      return "";
    case "ref":
      if (!FORM_ID.test(value)) {
        problems.add("page.form", "ref must be a form id: a lowercase letter, then lowercase letters, digits and `-`, at most 40 characters.", where(at));
        return null;
      }
      if (!ctx.forms.includes(value)) ctx.forms.push(value);
      return value;
    case "src": {
      const m = /^asset:(.*)$/.exec(value);
      if (!m || !ASSET_ID.test(m[1])) {
        problems.add("page.src", "An image's src must be asset:<assetId> of an uploaded image. Outside images are not allowed.", where(at));
        return null;
      }
      if (!ctx.assets.includes(m[1])) ctx.assets.push(m[1]);
      return value;
    }
    case "href":
      return resolveHref(value, ctx, at);
    default:
      return value;
  }
}
function resolveHref(value, ctx, at) {
  const { problems, where } = ctx;
  let url;
  try {
    url = new URL(value, ctx.base);
  } catch {
    problems.add("page.href", "The link is not a valid URL.", where(at));
    return null;
  }
  const add = (link) => {
    const key = JSON.stringify(link);
    if (!ctx.linkKeys.has(key)) {
      ctx.linkKeys.add(key);
      ctx.links.push(link);
    }
  };
  if (url.protocol === "mailto:" || url.protocol === "tel:") {
    add({ kind: url.protocol === "mailto:" ? "mailto" : "tel", url: url.href });
    return url.href;
  }
  if (url.protocol !== "https:") {
    problems.add("page.href", `Links may use https:, mailto: or tel: only; this one resolves to ${url.protocol}.`, where(at));
    return null;
  }
  if (url.username !== "" || url.password !== "") {
    problems.add("page.href", `A link cannot carry a username or password; this one resolves to host ${url.hostname}.`, where(at));
    return null;
  }
  if (url.origin === ctx.origin) {
    const path = url.pathname + url.search + url.hash;
    let again;
    try {
      again = new URL(path, ctx.origin + "/").href;
    } catch {
    }
    if (again !== url.href || !path.startsWith("/") || path.startsWith("//")) {
      problems.add("page.href", `The link resolves to ${url.href}, whose path cannot be written safely. Remove the empty path segment.`, where(at));
      return null;
    }
    add({ kind: "same-site", path });
    return path;
  }
  add({ kind: "off-site", url: url.href, host: url.host });
  return url.href;
}
var escText = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
var escAttr = (s) => escText(s).replace(/"/g, "&quot;");
function serialize(nodes, served, origin) {
  let out = "";
  for (const n of nodes) {
    if (typeof n === "string") {
      out += escText(n);
      continue;
    }
    out += `<${n.tag}`;
    for (const [name, value] of n.attrs) {
      const v = served && name === "src" ? ASSET_PATH + value.slice("asset:".length) : value;
      out += name === "open" ? " open" : ` ${name}="${escAttr(v)}"`;
    }
    if (served && n.tag === "a") {
      const href = n.attrs.find(([k]) => k === "href")?.[1];
      if (href !== void 0 && /^https:/.test(href) && new URL(href).origin !== origin) out += ` rel="noopener noreferrer"`;
    }
    out += ">";
    if (VOID.has(n.tag)) continue;
    if (n.tag === "pre" && typeof n.children[0] === "string" && n.children[0].startsWith("\n")) out += "\n";
    out += serialize(n.children, served, origin);
    out += `</${n.tag}>`;
  }
  return out;
}
var LOADERS = /* @__PURE__ */ new Set(["url", "src", "image-set", "image", "cross-fade", "element", "expression"]);
var FORM_TYPES = /* @__PURE__ */ new Set(["form", "input", "label", "button", "select", "textarea"]);
var ALLOWED_AT = /* @__PURE__ */ new Set(["media", "supports", "container", "keyframes"]);
var CSS_MAX_DEPTH = 16;
var unprefixed = (name) => name.toLowerCase().replace(/^-(webkit|moz|ms|o)-/, "");
var isNameStart = (c) => /[A-Za-z_\u0080-￿]/.test(c);
var isName = (c) => /[A-Za-z0-9_\-\u0080-￿]/.test(c);
function tokenizeCss(css, problems, where) {
  const toks = [];
  let i = 0;
  const startsIdent = (k) => {
    const c = css[k] ?? "";
    if (c === "-") return isNameStart(css[k + 1] ?? "") || css[k + 1] === "-";
    return isNameStart(c);
  };
  const name = (k) => {
    let j = k;
    while (j < css.length && isName(css[j])) j++;
    return j;
  };
  while (i < css.length) {
    const at = i;
    const c = css[i];
    if (css.startsWith("/*", i)) {
      const end = css.indexOf("*/", i + 2);
      if (end < 0) {
        problems.add("css.syntax", "A comment is never closed.", where(at));
        return null;
      }
      i = end + 2;
      toks.push({ t: "comment", v: "", at, end: i });
    } else if (/[\t\n\f ]/.test(c)) {
      while (i < css.length && /[\t\n\f ]/.test(css[i])) i++;
      toks.push({ t: "ws", v: " ", at, end: i });
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < css.length && css[j] !== c && css[j] !== "\n") j++;
      if (css[j] !== c) {
        problems.add("css.syntax", "A string is never closed on its line.", where(at));
        return null;
      }
      toks.push({ t: "string", v: css.slice(i + 1, j), at, end: j + 1 });
      i = j + 1;
    } else if (/[0-9]/.test(c) || (c === "." || c === "+" || c === "-") && /[0-9]/.test(css[i + 1] ?? "") || (c === "+" || c === "-") && css[i + 1] === "." && /[0-9]/.test(css[i + 2] ?? "")) {
      const m = /^[+-]?(?:[0-9]*\.[0-9]+|[0-9]+)(?:[eE][+-]?[0-9]+)?/.exec(css.slice(i, i + 64));
      i += m[0].length;
      if (css[i] === "%") i++;
      else if (startsIdent(i)) i = name(i);
      toks.push({ t: "num", v: css.slice(at, i), at, end: i });
    } else if (startsIdent(i)) {
      const j = name(i);
      const v = css.slice(i, j);
      if (css[j] === "(") {
        if (v.toLowerCase() === "url") {
          let k = j + 1;
          while (/[\t\n\f ]/.test(css[k] ?? "")) k++;
          if (css[k] !== '"' && css[k] !== "'") {
            const close = css.indexOf(")", j + 1);
            const body = close < 0 ? "" : css.slice(j + 1, close).trim();
            if (close < 0 || /["'(\t\n\f ]/.test(body)) {
              problems.add("css.syntax", "A url( ... ) is malformed or never closed.", where(at));
              return null;
            }
            toks.push({ t: "url", v: body, at, end: close + 1 });
            i = close + 1;
            continue;
          }
        }
        toks.push({ t: "function", v, at, end: j + 1 });
        i = j + 1;
      } else {
        toks.push({ t: "ident", v, at, end: j });
        i = j;
      }
    } else if (c === "@" && startsIdent(i + 1)) {
      const j = name(i + 1);
      toks.push({ t: "at", v: css.slice(i + 1, j), at, end: j });
      i = j;
    } else if (c === "#" && isName(css[i + 1] ?? "")) {
      const j = name(i + 1);
      toks.push({ t: "hash", v: css.slice(i + 1, j), at, end: j });
      i = j;
    } else if (css.startsWith("<!--", i)) {
      toks.push({ t: "cdo", v: "<!--", at, end: i + 4 });
      i += 4;
    } else if (css.startsWith("-->", i)) {
      toks.push({ t: "cdc", v: "-->", at, end: i + 3 });
      i += 3;
    } else if (":;,()[]{}".includes(c)) {
      toks.push({ t: c, v: c, at, end: i + 1 });
      i++;
    } else {
      toks.push({ t: "delim", v: c, at, end: i + 1 });
      i++;
    }
  }
  return toks;
}
var significant = (x) => x !== void 0 && x.t !== "ws" && x.t !== "comment";
function nextSig(toks, k) {
  for (let j = k + 1; j < toks.length; j++) if (significant(toks[j])) return toks[j];
  return void 0;
}
function prevSig(toks, k) {
  for (let j = k - 1; j >= 0; j--) if (significant(toks[j])) return toks[j];
  return void 0;
}
function checkLoads(toks, ctx) {
  for (let k = 0; k < toks.length && !ctx.problems.full; k++) {
    const tk = toks[k];
    if (tk.t === "cdo" || tk.t === "cdc") ctx.problems.add("css.syntax", "`<!--` and `-->` are not allowed in CSS.", ctx.where(tk.at));
    if ((tk.t === "ident" || tk.t === "function") && tk.v.toLowerCase().startsWith("--os-")) ctx.problems.add("css.reserved", "Custom properties starting with `--os-` are reserved for the kernel.", ctx.where(tk.at));
    if (tk.t === "url") assetUrl(tk.v, tk.at, tk.end, ctx);
    else if (tk.t === "function" && LOADERS.has(unprefixed(tk.v))) {
      if (tk.v.toLowerCase() === "url") {
        const s = nextSig(toks, k);
        const sAt = s ? toks.indexOf(s, k + 1) : -1;
        const close = sAt < 0 ? void 0 : nextSig(toks, sAt);
        if (s?.t === "string" && close?.t === ")") {
          assetUrl(s.v, tk.at, close.end, ctx);
          continue;
        }
      }
      ctx.problems.add("css.url", `${tk.v}() can load an outside resource and is not allowed. Use url(asset:<assetId>) for an uploaded image.`, ctx.where(tk.at));
    }
  }
}
function assetUrl(value, at, end, ctx) {
  const m = /^asset:(.*)$/.exec(value);
  if (!m || !ASSET_ID.test(m[1])) {
    ctx.problems.add("css.url", "url() may only name an uploaded image, as url(asset:<assetId>).", ctx.where(at));
    return;
  }
  if (!ctx.assets.includes(m[1])) ctx.assets.push(m[1]);
  ctx.rewrites.push({ at, end, text: `url(${ASSET_PATH}${m[1]})` });
}
var SELECTOR_TYPES = new Set([...ALLOWED_ELEMENTS, "html", "body"].filter((t) => t !== "os-form"));
var SELECTOR_FUNCTIONS = /* @__PURE__ */ new Set(["is", "where", "not", "matches", "any"]);
var NTH_FUNCTIONS = /* @__PURE__ */ new Set(["nth-child", "nth-last-child"]);
function checkSelector(toks, ctx) {
  const { problems, where } = ctx;
  const at = toks[0]?.at ?? 0;
  const frames = [];
  let anchored = false;
  let rootOnly = true;
  let started = false;
  const endCompound = (k) => {
    if (started && !anchored && !rootOnly) problems.add("css.selector", "Each part of a selector needs a type, class or id: a part made only of pseudo-classes, such as `:checked` or `:not(.x)`, matches every element like `*`.", where(toks[k]?.at ?? at));
    anchored = false;
    rootOnly = true;
    started = false;
  };
  const comb = (x) => x?.t === "," || x?.t === "delim" && ">+~".includes(x.v);
  for (let k = 0; k < toks.length && !problems.full; k++) {
    const tk = toks[k];
    const prev = toks[k - 1];
    if (tk.t === "[") problems.add("css.selector", "Attribute selectors are not allowed.", where(tk.at));
    if (tk.t === "delim" && tk.v === "*") problems.add("css.selector", "The universal selector `*` is not allowed.", where(tk.at));
    if (tk.t === "delim" && tk.v === "|") problems.add("css.selector", "Namespace selectors are not allowed.", where(tk.at));
    if (tk.t === "function" && unprefixed(tk.v) === "has") problems.add("css.selector", ":has() is not allowed.", where(tk.at));
    const nameLike = tk.t === "ident" || tk.t === "hash" || tk.t === "function";
    if (nameLike && tk.v.toLowerCase().startsWith("os-")) problems.add("css.selector", "Names starting with `os-` are reserved for the kernel.", where(tk.at));
    const afterColon = prev?.t === ":";
    const top = frames[frames.length - 1];
    if (tk.t === "ident" && top?.nth && tk.v.toLowerCase() === "of") {
      top.selectors = true;
      continue;
    }
    const inSelector = top === void 0 || top.selectors;
    const isType = tk.t === "ident" && !afterColon && !(prev?.t === "delim" && prev.v === ".");
    if (isType) {
      const type = tk.v.toLowerCase();
      if (FORM_TYPES.has(type)) problems.add("css.selector", `Selectors cannot name <${type}>: the kernel owns the form.`, where(tk.at));
      else if (inSelector && !SELECTOR_TYPES.has(type)) problems.add("css.selector", `Selectors can name only elements a page can hold; <${type}> is not one.`, where(tk.at));
    }
    if (tk.t === "function") {
      const fn = unprefixed(tk.v);
      frames.push({ selectors: inSelector && afterColon && SELECTOR_FUNCTIONS.has(fn), nth: afterColon && NTH_FUNCTIONS.has(fn) });
    } else if (tk.t === "(") frames.push({ selectors: false, nth: false });
    else if (tk.t === ")") frames.pop();
    const depth = frames.length;
    if (depth > 0 && !(tk.t === "function" && depth === 1)) continue;
    if (tk.t === "ws" || tk.t === "comment") {
      const next = nextSig(toks, k);
      if (started && next && !comb(next) && !comb(prevSig(toks, k))) endCompound(k);
      continue;
    }
    if (comb(tk)) {
      endCompound(k);
      continue;
    }
    started = true;
    if (isType || tk.t === "hash" || tk.t === "ident" && prev?.t === "delim" && prev.v === ".") anchored = true;
    const isRoot = tk.t === "ident" && afterColon && tk.v.toLowerCase() === "root" && toks[k - 2]?.t !== ":";
    if (!(tk.t === ":" || isRoot)) rootOnly = false;
  }
  endCompound(toks.length - 1);
}
function checkKeyframeSelector(toks, ctx) {
  for (const tk of toks) {
    if (tk.t === "ws" || tk.t === "comment" || tk.t === ",") continue;
    if (tk.t === "num" && /%$/.test(tk.v)) continue;
    if (tk.t === "ident" && /^(from|to)$/i.test(tk.v)) continue;
    ctx.problems.add("css.syntax", "A keyframe selector is from, to or a percentage.", ctx.where(tk.at));
    return;
  }
}
function checkCssStructure(toks, ctx) {
  const { problems, where } = ctx;
  let k = 0;
  const sig = (x) => x.t !== "ws" && x.t !== "comment";
  const ruleList = (nested, keyframes, depth) => {
    for (; ; ) {
      if (problems.full) {
        k = toks.length;
        return;
      }
      while (k < toks.length && !sig(toks[k])) k++;
      if (k >= toks.length) {
        if (nested) problems.add("css.braces", "A `{` is never closed.", where(toks[toks.length - 1]?.at ?? 0));
        return;
      }
      const first = toks[k];
      if (first.t === "}") {
        if (!nested) problems.add("css.braces", "A `}` has no matching `{`.", where(first.at));
        k++;
        if (nested) return;
        continue;
      }
      if (first.t === "at") {
        const name = first.v.toLowerCase();
        if (!ALLOWED_AT.has(unprefixed(name)) || name !== unprefixed(name) && unprefixed(name) !== "keyframes") {
          problems.add("css.at-rule", `@${first.v} is not allowed. At-rules allowed: @media, @supports, @container, @keyframes.`, where(first.at));
        }
        k++;
        const prelude2 = readPrelude();
        if (prelude2 === null) return;
        if (toks[k]?.t !== "{") {
          problems.add("css.syntax", `@${first.v} needs a block.`, where(first.at));
          k++;
          continue;
        }
        if (depth >= CSS_MAX_DEPTH) {
          problems.add("css.too-deep", `At-rules can be nested at most ${CSS_MAX_DEPTH} levels deep.`, where(first.at));
          k = toks.length;
          return;
        }
        if (unprefixed(name) === "keyframes") {
          const id = prelude2.find(significant);
          if (id && (id.t === "ident" || id.t === "string") && id.v.toLowerCase().startsWith("os-")) problems.add("css.reserved", "Keyframes names starting with `os-` are reserved for the kernel.", where(id.at));
        }
        k++;
        ruleList(true, unprefixed(name) === "keyframes", depth + 1);
        continue;
      }
      const start = k;
      const prelude = readPrelude();
      if (prelude === null) return;
      if (toks[k]?.t !== "{") {
        problems.add("css.syntax", "Expected a selector followed by `{`; declarations go inside a rule.", where(toks[start].at));
        k++;
        continue;
      }
      if (keyframes) checkKeyframeSelector(prelude, ctx);
      else if (prelude.filter(sig).length === 0) problems.add("css.selector", "A rule needs a selector.", where(toks[start].at));
      else checkSelector(trim(prelude), ctx);
      k++;
      declarations();
    }
  };
  const trim = (p) => {
    let a = 0;
    let b = p.length;
    while (a < b && !sig(p[a])) a++;
    while (b > a && !sig(p[b - 1])) b--;
    return p.slice(a, b);
  };
  const readPrelude = () => {
    const out = [];
    const open = [];
    while (k < toks.length) {
      const tk = toks[k];
      if (open.length === 0 && (tk.t === "{" || tk.t === ";" || tk.t === "}")) return out;
      if (tk.t === "(" || tk.t === "function") open.push(")");
      else if (tk.t === "[") open.push("]");
      else if (tk.t === ")" || tk.t === "]") {
        if (open.pop() !== tk.t) {
          problems.add("css.braces", `A \`${tk.t}\` has no matching opening bracket.`, where(tk.at));
          return null;
        }
      } else if (tk.t === "{" || tk.t === "}") {
        problems.add("css.braces", "Braces cannot stand inside brackets.", where(tk.at));
        return null;
      }
      out.push(tk);
      k++;
    }
    if (open.length > 0) problems.add("css.braces", "A `(` or `[` is never closed.", where(toks[toks.length - 1]?.at ?? 0));
    else problems.add("css.braces", "The stylesheet ends inside a rule.", where(toks[toks.length - 1]?.at ?? 0));
    return null;
  };
  const declarations = () => {
    const open = [];
    while (k < toks.length) {
      const tk = toks[k];
      if (tk.t === "(" || tk.t === "function") open.push(")");
      else if (tk.t === "[") open.push("]");
      else if (tk.t === ")" || tk.t === "]") {
        if (open.pop() !== tk.t) {
          problems.add("css.braces", `A \`${tk.t}\` has no matching opening bracket.`, where(tk.at));
          k = toks.length;
          return;
        }
      } else if (tk.t === "{") {
        problems.add("css.syntax", "Nested rules and blocks inside a declaration are not allowed.", where(tk.at));
        k = toks.length;
        return;
      } else if (tk.t === "}") {
        if (open.length > 0) {
          problems.add("css.braces", "A `(` or `[` is never closed.", where(tk.at));
          k = toks.length;
          return;
        }
        k++;
        return;
      }
      k++;
    }
    problems.add("css.braces", "A `{` is never closed.", where(toks[toks.length - 1]?.at ?? 0));
  };
  ruleList(false, false, 0);
}
function checkCss(css, problems, assets) {
  const before2 = problems.list.length;
  const where = locator(css, "css ");
  if (utf8Length(css) > PAGE_LIMITS.cssBytes) {
    problems.add("css.too-large", `The stylesheet can be at most ${PAGE_LIMITS.cssBytes / 1024} KiB.`, "css");
    return null;
  }
  if (CONTROL.test(css)) {
    problems.add("css.syntax", "The stylesheet holds a control character.", where(css.search(CONTROL)));
    return null;
  }
  for (const [needle, message] of [
    ["\\", "Backslash escapes are not allowed in CSS."],
    ["</", "`</` is not allowed in CSS."]
  ]) {
    const at = css.indexOf(needle);
    if (at >= 0) problems.add("css.syntax", message, where(at));
  }
  if (problems.list.length > before2) return null;
  const toks = tokenizeCss(css, problems, where);
  if (!toks) return null;
  const ctx = { problems, where, assets, rewrites: [] };
  checkLoads(toks, ctx);
  checkCssStructure(toks, ctx);
  if (problems.list.length > before2) return null;
  let served = "";
  let last = 0;
  for (const r of ctx.rewrites.sort((a, b) => a.at - b.at)) {
    served += css.slice(last, r.at) + r.text;
    last = r.end;
  }
  return { served: served + css.slice(last) };
}
var PIN_TEXT = "display:block!important;visibility:visible!important;opacity:1!important;transform:none!important;clip-path:none!important;filter:none!important;position:static!important;width:auto!important;height:auto!important;min-height:0!important;max-height:none!important;overflow:visible!important;margin:12px 0!important;padding:8px!important;color:#1a1a1a!important;-webkit-text-fill-color:#1a1a1a!important;background:#ffffff!important;font-size:16px!important;line-height:22px!important;font-family:system-ui,sans-serif!important;font-weight:400!important;font-style:normal!important;letter-spacing:normal!important;word-spacing:normal!important;text-indent:0!important;text-transform:none!important;text-shadow:none!important;text-align:start!important;writing-mode:horizontal-tb!important;pointer-events:auto!important;cursor:default!important;user-select:text!important;";
var PIN_CONTROL = "visibility:visible!important;opacity:1!important;transform:none!important;clip-path:none!important;filter:none!important;position:static!important;pointer-events:auto!important;";
var OS_FORMS_CSS = `.os-form{display:block;margin:16px 0}.os-fieldset{border:0;margin:0;padding:0;min-width:0}.os-legend{font-weight:600;padding:0;margin:0 0 8px}.os-label{display:block;margin:12px 0 4px}.os-input{display:block;width:100%;max-width:480px;font:inherit;padding:6px}.os-check{display:block;margin:12px 0}.os-consent,.os-identity{${PIN_TEXT}}.os-consent-box{${PIN_CONTROL}display:inline-block!important;width:20px!important;height:20px!important;min-width:20px!important;min-height:20px!important;margin:0 8px 0 0!important;padding:0!important;appearance:auto!important;-webkit-appearance:checkbox!important;vertical-align:middle!important}.os-submit{${PIN_CONTROL}display:inline-block!important;width:auto!important;height:auto!important;min-height:32px!important;margin:16px 0 0!important;padding:8px 20px!important;font-size:16px!important;line-height:20px!important;color:#ffffff!important;-webkit-text-fill-color:#ffffff!important;background:#1a1a1a!important;border:1px solid #1a1a1a!important;cursor:pointer!important}.os-hp{position:absolute!important;left:-10000px!important;top:auto!important;width:1px!important;height:1px!important;overflow:hidden!important}.os-form-gone{display:block;margin:16px 0;font-style:italic}`;
var OS_BASE_CSS = "*,*::before,*::after{box-sizing:border-box}body{margin:0;font-family:system-ui,sans-serif;line-height:1.5}img{max-width:100%;height:auto}";
function pageStyle(pluginCss) {
  return `@layer os-forms, os-base, plugin;
@layer os-forms {${OS_FORMS_CSS}}
@layer os-base {${OS_BASE_CSS}}
@layer plugin {
${pluginCss}
}
`;
}
function pageDocument(o) {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escText(o.title)}</title>
` + (o.description === null ? "" : `<meta name="description" content="${escAttr(o.description)}">
`) + `<style>${o.style}</style>
</head>
<body>
` + o.body + "\n</body>\n</html>\n";
}
async function styleHash(style) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(style)));
  return `'sha256-${btoa(String.fromCharCode(...digest))}'`;
}
var normalize = (s) => s.replace(/\r\n?/g, "\n");
function plainText(field, value, max, problems) {
  if (typeof value !== "string") {
    problems.add(`page.${field}`, `The ${field} must be text.`, field);
    return null;
  }
  const v = normalize(value);
  if ([...v].length > max) problems.add(`page.${field}`, `The ${field} can be at most ${max} characters.`, field);
  else if (/[\n\t]/.test(v) || CONTROL.test(v)) problems.add(`page.${field}`, `The ${field} is one line of text, with no control characters.`, field);
  else return v;
  return null;
}
function acceptedOrigin(u) {
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && (u.hostname === "localhost" || u.hostname.endsWith(".localhost"));
}
async function checkPage(input, opts) {
  const problems = new Problems();
  let origin;
  let base;
  try {
    const parsed = new URL(opts.publicOrigin);
    if (!acceptedOrigin(parsed)) throw new Error("not https");
    origin = parsed.origin;
    base = new URL(opts.path, origin + "/");
  } catch {
    problems.add("page.origin", "The public origin must be an https: origin such as https://example.com (PUBLIC_ORIGIN), or http: on localhost in local development, with a page path.", "publicOrigin");
    return { ok: false, problems: problems.list };
  }
  if (typeof input.html !== "string") problems.add("page.html", "html must be text: a body fragment.", "html");
  if (input.css !== void 0 && typeof input.css !== "string") problems.add("css.type", "css must be text.", "css");
  const title = input.title === void 0 ? "" : plainText("title", input.title, PAGE_LIMITS.titleChars, problems);
  const description = input.description === void 0 ? null : plainText("description", input.description, PAGE_LIMITS.descriptionChars, problems);
  if (problems.list.length > 0) return { ok: false, problems: problems.list };
  const html = normalize(input.html);
  const css = normalize(input.css ?? "");
  const where = locator(html);
  const ctx = { problems, where, base, origin, links: [], linkKeys: /* @__PURE__ */ new Set(), assets: [], forms: [] };
  let tree = null;
  if (utf8Length(html) > PAGE_LIMITS.fragmentBytes) problems.add("page.too-large", `The HTML can be at most ${PAGE_LIMITS.fragmentBytes / 1024} KiB.`, "html");
  else if (CONTROL.test(html)) problems.add("page.text", "The HTML holds a control character.", where(html.search(CONTROL)));
  else tree = parseFragment(html, ctx);
  const checked = problems.full ? null : checkCss(css, problems, ctx.assets);
  if (ctx.links.length > PAGE_LIMITS.links) problems.add("page.too-many-links", `A page can have at most ${PAGE_LIMITS.links} different links; this one has ${ctx.links.length}.`, "html");
  if (ctx.assets.length > PAGE_LIMITS.images) problems.add("page.too-many-images", `A page can use at most ${PAGE_LIMITS.images} different images; this one uses ${ctx.assets.length}.`, "html");
  if (ctx.forms.length > PAGE_LIMITS.forms) problems.add("page.too-many-forms", `A page can place at most ${PAGE_LIMITS.forms} different forms; this one places ${ctx.forms.length}.`, "html");
  if (problems.list.length > 0 || !tree || !checked) return { ok: false, problems: problems.list };
  const style = pageStyle(checked.served);
  const links = ctx.links;
  return {
    ok: true,
    fragment: serialize(tree.children, false, origin),
    css,
    title,
    description,
    document: pageDocument({ title, description, style, body: serialize(tree.children, true, origin) }),
    style,
    styleHash: await styleHash(style),
    links,
    offSiteHosts: [...new Set(links.flatMap((l) => l.kind === "off-site" ? [l.host] : []))].sort(),
    assets: ctx.assets,
    forms: ctx.forms
  };
}

// worker/kernel/page-check.ts
var ORIGIN_NOT_CONFIGURED = "The public address of this workspace is not configured yet, so pages cannot be checked or published. The person who deploys opensignoff sets publicOrigin in deploy.local.json (docs/deploy.md).";
var refused = (code, message, where) => ({ ok: false, problems: [{ code, message, where }] });
var SERIALIZED_MAX_BYTES = 250 * 1024;
var DOCUMENT_MAX_BYTES = 400 * 1024;
var INPUT_KEYS = /* @__PURE__ */ new Set(["path", "title", "description", "html", "css"]);
async function checkPageInput(env, input) {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return refused("page.input", "The input must be an object { path, title, description?, html, css? }.", "input");
  const o = input;
  const unknown = Object.keys(o).filter((k) => !INPUT_KEYS.has(k));
  if (unknown.length) return refused("page.input", `Unknown field${unknown.length === 1 ? "" : "s"}: ${unknown.slice(0, 5).join(", ")}. A page has path, title, description, html and css.`, "input");
  if (typeof o.path !== "string") return refused("page.path", "path must be text, such as /holidays.", "path");
  const pathProblem = pagePathProblem(o.path);
  if (pathProblem) return refused("page.path", `The path is not allowed: ${pathProblem}.`, "path");
  if (typeof o.title !== "string") return refused("page.title", "title must be text.", "title");
  const origin = env.PUBLIC_ORIGIN?.trim();
  if (!origin) return refused("page.origin", ORIGIN_NOT_CONFIGURED, "publicOrigin");
  const r = await checkPage({ html: o.html, title: o.title, description: o.description, css: o.css }, { publicOrigin: origin, path: o.path });
  if (!r.ok) return r;
  const bytes = (s) => new TextEncoder().encode(s).length;
  if (bytes(r.fragment) + bytes(r.css) > SERIALIZED_MAX_BYTES || bytes(r.document) > DOCUMENT_MAX_BYTES) {
    return refused("page.too-large", `The page is too large once written out: the HTML and CSS can be at most ${SERIALIZED_MAX_BYTES / 1024} KiB together after escaping (characters such as < > & and quotes take more room).`, "html");
  }
  return {
    ok: true,
    page: {
      path: o.path,
      url: new URL(o.path, new URL(origin).origin + "/").href,
      title: r.title,
      description: r.description,
      fragment: r.fragment,
      css: r.css,
      document: r.document,
      styleHash: r.styleHash,
      links: r.links,
      offSiteHosts: r.offSiteHosts,
      forms: r.forms,
      assetIds: r.assets
    }
  };
}

// worker/kernel/forms.ts
var FORM_PATH = "/_os/f/";
var BODY_MAX_BYTES = 16 * 1024;
var MAX_NAMES = 30;
var VALUE_MAX_CHARS = 5e3;
var UTM_MAX_CHARS = 200;
var MIN_AGE_MS = 3e3;
var MAX_AGE_MS = 24 * 36e5;
var ENTRY_MAX_CHARS = 16384;
var UTM_NAMES = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"];
var KERNEL_NAMES = /* @__PURE__ */ new Set(["_os_t", "_os_hp", "_os_consent", ...UTM_NAMES]);
var GONE_LINE = "This form is no longer available.";
var COLLECT_SCOPE = "forms.collect";
function formsOf(m) {
  return m?.public?.forms ?? [];
}
function canonicalJson3(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson3).join(",")}]`;
  if (v !== null && typeof v === "object")
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson3(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
var hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
var sha256Hex = async (text) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
var declarationHash = (f) => sha256Hex(canonicalJson3(f));
var identityLine = (i) => `${i.name}, ${i.address}. You can unsubscribe at any time.`;
function snapshotTexts(s) {
  const d = s.declaration;
  const out = [
    [`form ${s.id} title`, d.title],
    [`form ${s.id} submitLabel`, d.submitLabel]
  ];
  for (const f of d.fields) {
    out.push([`form ${s.id} field ${f.name} label`, f.label]);
    for (const o of f.options ?? []) out.push([`form ${s.id} field ${f.name} option`, o]);
  }
  if (s.consentText !== null) out.push([`form ${s.id} consent`, s.consentText]);
  if (s.identityLine !== null) out.push([`form ${s.id} business identity`, s.identityLine]);
  return out;
}
var maxLengthOf = (f) => f.maxLength ?? (f.contactField === "phone" ? 40 : 200);
var AUTOCOMPLETE = { name: "name", email: "email", phone: "tel" };
function renderForm(o) {
  const d = o.snapshot.declaration;
  const id = (name) => `os-${o.n}-${name}`;
  let out = `<form class="os-form" method="post" action="${escAttr(`${o.origin}${FORM_PATH}${o.plugin}/${d.id}`)}" accept-charset="utf-8">`;
  out += `<fieldset class="os-fieldset"><legend class="os-legend">${escText(d.title)}</legend>`;
  for (const f of d.fields) {
    const req = f.required ? " required" : "";
    const label = escText(f.label) + (f.required ? " (required)" : "");
    if (f.type === "checkbox") {
      out += `<label class="os-check" for="${id(f.name)}"><input class="os-check-box" id="${id(f.name)}" name="${f.name}" type="checkbox" value="yes"${req}> ${label}</label>`;
      continue;
    }
    out += `<label class="os-label" for="${id(f.name)}">${label}</label>`;
    const ac = f.contactField ? ` autocomplete="${AUTOCOMPLETE[f.contactField]}"` : "";
    if (f.type === "textarea") out += `<textarea class="os-input" id="${id(f.name)}" name="${f.name}" maxlength="${maxLengthOf(f)}" rows="4"${req}></textarea>`;
    else if (f.type === "select") {
      out += `<select class="os-input" id="${id(f.name)}" name="${f.name}"${req}><option value="">Choose one</option>`;
      for (const opt of f.options ?? []) out += `<option value="${escAttr(opt)}">${escText(opt)}</option>`;
      out += "</select>";
    } else out += `<input class="os-input" id="${id(f.name)}" name="${f.name}" type="${f.type}" maxlength="${maxLengthOf(f)}"${ac}${req}>`;
  }
  out += `<label class="os-hp" for="${id("_os_hp")}">Leave this field empty</label><input class="os-hp" id="${id("_os_hp")}" name="_os_hp" type="text" tabindex="-1" autocomplete="off">`;
  if (o.snapshot.consentText !== null) {
    out += `<label class="os-consent" for="${id("_os_consent")}"><input class="os-consent-box" id="${id("_os_consent")}" name="_os_consent" type="checkbox" value="yes"> ${escText(o.snapshot.consentText)}</label>`;
    out += `<label class="os-identity" for="${id("_os_consent")}">${escText(o.snapshot.identityLine ?? "")}</label>`;
  }
  out += `<button class="os-submit" type="submit">${escText(d.submitLabel)}</button></fieldset></form>`;
  return out;
}
var placeholder = (id) => `<os-form ref="${id}"></os-form>`;
async function renderPageForms(o) {
  const snapshots = [];
  for (const id of o.forms) {
    const declaration = o.declared.get(id);
    if (!declaration) throw new Error(`form ${id} is not declared`);
    snapshots.push({
      id,
      hash: await declarationHash(declaration),
      declaration,
      consentText: declaration.consent ? declaration.consent.text : null,
      identityLine: declaration.consent && o.identity ? identityLine(o.identity) : null
    });
  }
  const bySnap = new Map(snapshots.map((s) => [s.id, s]));
  const { head, body } = splitDocument(o.document);
  let n = 0;
  const rendered = body.replace(/<os-form ref="([a-z][a-z0-9-]{0,39})"><\/os-form>/g, (_m, id) => {
    const s = bySnap.get(id);
    return s ? renderForm({ origin: o.origin, plugin: o.plugin, n: ++n, snapshot: s }) : placeholder(id);
  });
  return { document: head + rendered, snapshots };
}
function splitDocument(doc) {
  const end = doc.indexOf("</style>");
  const at = end < 0 ? 0 : end + "</style>".length;
  return { head: doc.slice(0, at), body: doc.slice(at) };
}
async function formStillValid(snapshot, manifest) {
  if (!manifest || !effectiveScopes(manifest.scopes ?? []).includes(COLLECT_SCOPE)) return false;
  const current = formsOf(manifest).find((f) => f.id === snapshot.id);
  return current !== void 0 && await declarationHash(current) === snapshot.hash;
}
var FORM_TAG = /<form class="os-form" method="post" action="[^"]*\/_os\/f\/[a-z0-9-]+\/([a-z0-9-]+)" accept-charset="utf-8">([\s\S]*?)<\/form>/g;
async function serveForms(env, o) {
  if (o.snapshots.length === 0) return o.document;
  const now = o.now ?? Date.now();
  const valid = /* @__PURE__ */ new Map();
  for (const s of o.snapshots) valid.set(s.id, await formStillValid(s, o.manifest));
  const tokens = /* @__PURE__ */ new Map();
  for (const s of o.snapshots) if (valid.get(s.id)) tokens.set(s.id, await signToken(env, { plugin: o.plugin, formId: s.id, versionId: o.versionId, at: now, thanks: s.declaration.thanksPath ?? "" }));
  let hidden = "";
  for (const name of UTM_NAMES) {
    const v = cleanUtm(o.utm.get(name));
    if (v) hidden += `<input type="hidden" name="${name}" value="${escAttr(v)}">`;
  }
  const { head, body } = splitDocument(o.document);
  return head + body.replace(FORM_TAG, (whole, id) => {
    if (!valid.get(id)) return `<p class="os-form-gone">${GONE_LINE}</p>`;
    const open = whole.indexOf(">") + 1;
    return whole.slice(0, open) + `<input type="hidden" name="_os_t" value="${escAttr(tokens.get(id))}">` + hidden + whole.slice(open);
  });
}
var CONTROL2 = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
function cleanUtm(v) {
  if (v === null) return null;
  const s = v.replace(new RegExp(CONTROL2.source, "g"), "").slice(0, UTM_MAX_CHARS);
  return s === "" ? null : s;
}
var TOKEN_LABEL = "opensignoff-form-token-v1";
var CLIENT_LABEL = "opensignoff-form-client-v1";
var keyCache = /* @__PURE__ */ new Map();
function derivedKey(env, label) {
  const secret = env.VAULT_KEY?.trim();
  if (!secret) return Promise.reject(new Error("the vault key (VAULT_KEY) is not configured; form tokens cannot be signed"));
  const cacheKey = `${label}
${secret}`;
  let p = keyCache.get(cacheKey);
  if (!p) {
    p = (async () => {
      const base = await crypto.subtle.importKey("raw", unb64(secret), "HKDF", false, ["deriveKey"]);
      return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode(label) }, base, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign", "verify"]);
    })();
    p.catch(() => keyCache.delete(cacheKey));
    keyCache.set(cacheKey, p);
  }
  return p;
}
var b64url2 = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function unb64url(s) {
  try {
    return unb64(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - s.length % 4) % 4));
  } catch {
    return null;
  }
}
var tokenMessage = (c) => new TextEncoder().encode(`v1
${c.plugin}
${c.formId}
${c.versionId}
${c.at}
${c.thanks}`);
var TOKEN_RE = /^v1\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(\d{13})\.((?:\/[a-z0-9-]+)*)\.([A-Za-z0-9_-]{43})$/;
async function signToken(env, c) {
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await derivedKey(env, TOKEN_LABEL), tokenMessage(c)));
  return `v1.${c.versionId}.${c.at}.${c.thanks}.${b64url2(sig)}`;
}
async function verifyToken(env, plugin, formId, token) {
  if (token === void 0 || token.length > 300) return null;
  const m = TOKEN_RE.exec(token);
  if (!m) return null;
  const sig = unb64url(m[4]);
  if (!sig) return null;
  const claims = { plugin, formId, versionId: m[1], at: Number(m[2]), thanks: m[3] };
  return await crypto.subtle.verify("HMAC", await derivedKey(env, TOKEN_LABEL), sig, tokenMessage(claims)) ? claims : null;
}
function clientAddress(raw) {
  if (raw === null) return null;
  const s = raw.trim();
  const v4 = (x) => {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(x);
    return m && m.slice(1).every((p) => Number(p) <= 255) ? m.slice(1).map(Number).join(".") : null;
  };
  const four = v4(s);
  if (four) return four;
  if (!s.includes(":") || !/^[0-9a-fA-F:.]+$/.test(s) || s.length > 45) return null;
  let host;
  try {
    host = new URL(`http://[${s}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  const groups = expandV6(host);
  if (!groups) return null;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 65535) return `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`;
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(":")}::/64`;
}
function expandV6(h) {
  const [a, b] = h.split("::");
  const part = (x) => x ? x.split(":").map((g) => parseInt(g, 16)) : [];
  const left = part(a);
  const right = b === void 0 ? [] : part(b);
  const fill = 8 - left.length - right.length;
  if (b === void 0 ? left.length !== 8 : fill < 0) return null;
  const out = [...left, ...new Array(b === void 0 ? 0 : fill).fill(0), ...right];
  return out.length === 8 && out.every((g) => Number.isInteger(g) && g >= 0 && g <= 65535) ? out : null;
}
async function gateKeys(env, plugin, formId, address) {
  const form = await clientHash(env, `form:${plugin}/${formId}`);
  return address === null ? { client: `n:${form}`, form: null } : { client: `c:${await clientHash(env, address)}`, form: `f:${form}` };
}
async function clientHash(env, address) {
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await derivedKey(env, CLIENT_LABEL), new TextEncoder().encode(address)));
  return hex(sig.buffer).slice(0, 32);
}
var FORM_LIMITS = {
  clientForm: { lim: 5, windowSec: 600 },
  clientAll: { lim: 20, windowSec: 3600 },
  noIp: { lim: 30, windowSec: 3600 },
  formHour: { lim: 300, windowSec: 3600 },
  formDay: { lim: 2e3, windowSec: 86400 },
  deployDay: { lim: 5e3, windowSec: 86400 }
};
var DEPLOY_DAY_KEY = "dd:all";
var DEPLOY_NOTICE_KEY = "notice:deploy-day";
function formLimits(env) {
  const out = { ...FORM_LIMITS };
  if (!testMode(env) || !env.TEST_FORM_LIMITS) return out;
  const o = JSON.parse(env.TEST_FORM_LIMITS);
  for (const k of Object.keys(out)) if (typeof o[k] === "number") out[k] = { ...out[k], lim: Math.min(out[k].lim, o[k]) };
  return out;
}
var windowOf = (now, windowSec) => {
  const ms = windowSec * 1e3;
  const start = Math.floor(now / ms) * ms;
  return { windowStart: start, endsAt: start + ms };
};
function counterKeys(limits, form, clientHashHex, now) {
  const k = (name, key) => ({ key, lim: limits[name].lim, ...windowOf(now, limits[name].windowSec) });
  const client = clientHashHex === null ? [k("noIp", `nf:${form}`)] : [k("clientForm", `cf:${clientHashHex}:${form}`), k("clientAll", `ca:${clientHashHex}`)];
  return [...client, k("formHour", `fh:${form}`), k("formDay", `fd:${form}`), k("deployDay", DEPLOY_DAY_KEY)];
}
function counterStatements(db, keys2, placed) {
  const pairs = keys2.map(() => "(?, ?)").join(", ");
  const pairArgs = keys2.flatMap((k) => [k.key, k.windowStart]);
  const insert = db.prepare(`INSERT OR IGNORE INTO form_counters (key, window_start, lim, n, ends_at) VALUES ${keys2.map(() => "(?, ?, ?, 0, ?)").join(", ")}`).bind(...keys2.flatMap((k) => [k.key, k.windowStart, k.lim, k.endsAt]));
  const placedSql = placed ? " AND EXISTS (SELECT 1 FROM pages p JOIN page_versions v ON v.id = p.version_id WHERE p.version_id = ? AND v.plugin = ? AND EXISTS (SELECT 1 FROM json_each(v.forms) WHERE value = ?))" : "";
  const update = db.prepare(
    `UPDATE form_counters SET n = n + 1 WHERE (key, window_start) IN (VALUES ${pairs}) AND NOT EXISTS (SELECT 1 FROM form_counters WHERE (key, window_start) IN (VALUES ${pairs}) AND n >= lim)${placedSql} RETURNING key`
  ).bind(...pairArgs, ...pairArgs, ...placed ? [placed.versionId, placed.plugin, placed.formId] : []);
  return [insert, update];
}
async function counterRows(db, keys2) {
  const pairs = keys2.map(() => "(?, ?)").join(", ");
  return (await db.prepare(`SELECT key, window_start, lim, n, ends_at FROM form_counters WHERE (key, window_start) IN (VALUES ${pairs})`).bind(...keys2.flatMap((k) => [k.key, k.windowStart])).all()).results;
}
async function purgeFormCounters(env, now = Date.now()) {
  const db = await database(env);
  return (await db.prepare("DELETE FROM form_counters WHERE ends_at <= ?").bind(now).run()).meta.changes;
}
var PLAIN = { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" };
var REFUSALS = {
  "form.origin": { status: 403, text: "This form can only be sent from its own page.\n" },
  "form.content-type": { status: 415, text: "This form must be sent as an ordinary web form.\n" },
  "form.too-large": { status: 413, text: "The form is too large to send. Please shorten your answers and try again.\n" },
  "form.malformed": { status: 400, text: "The form could not be read. Please reload the page and try again.\n" },
  "form.token": { status: 400, text: "This form was not sent from its page. Please reload the page and try again.\n" },
  "form.expired": { status: 400, text: "This form has expired. Reload the page and try again.\n" },
  "form.rate": { status: 429, text: "Too many forms were sent. Please wait a little and try again.\n" },
  "form.unknown": { status: 404, text: `${GONE_LINE}
` },
  "form.invalid": { status: 400, text: "Some answers need another look:\n" },
  "form.entry-too-large": { status: 413, text: "Your answers are too long to save. Please shorten them and try again.\n" }
};
function refuse2(code, extra = "", headers = {}) {
  const r = REFUSALS[code];
  return new Response(r.text + extra, { status: r.status, headers: { ...PLAIN, ...headers } });
}
var THANKS_HTML = '<!DOCTYPE html>\n<html>\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>Thank you</title>\n</head>\n<body>\n<h1>Thank you</h1>\n<p>Your form was sent.</p>\n</body>\n</html>\n';
var THANKS_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store"
};
var thanks = (path) => path ? new Response(null, { status: 303, headers: { location: path, "cache-control": "no-store" } }) : new Response(THANKS_HTML, { headers: THANKS_HEADERS });
var lastNoIpLog = 0;
var warnedNoGate = false;
async function readCapped(request) {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (; ; ) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > BODY_MAX_BYTES) {
      await reader.cancel().catch(() => {
      });
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) out.set(c, at), at += c.byteLength;
  return out;
}
async function handleFormPost(request, env, plugin, formId, origin, opts = {}) {
  const now = opts.now ?? Date.now;
  const o = request.headers.get("origin");
  if (o !== null && o !== "null" && o !== origin) return refuse2("form.origin");
  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") return refuse2("form.content-type");
  const declared = request.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= BODY_MAX_BYTES)) return refuse2("form.too-large");
  const bytes = await readCapped(request);
  if (bytes === null) return refuse2("form.too-large");
  const text = new TextDecoder().decode(bytes);
  const params = new URLSearchParams(text);
  const values = /* @__PURE__ */ new Map();
  for (const [k, v] of params) {
    if (values.has(k) || values.size >= MAX_NAMES || v.length > VALUE_MAX_CHARS || k.length > 64) return refuse2("form.malformed");
    values.set(k, v);
  }
  const claims = await verifyToken(env, plugin, formId, values.get("_os_t"));
  if (!claims) return refuse2("form.token");
  const age = now() - claims.at;
  if (age > MAX_AGE_MS || age < -6e4) return refuse2("form.expired");
  if ((values.get("_os_hp") ?? "") !== "" || age < MIN_AGE_MS) return thanks(claims.thanks);
  const address = clientAddress(request.headers.get("cf-connecting-ip"));
  const formKey = `${plugin}/${formId}`;
  const client = address === null ? null : await clientHash(env, address);
  if (address === null && now() - lastNoIpLog > 36e5) {
    lastNoIpLog = now();
    console.log("form endpoint: a post arrived without a client IP (cf-connecting-ip); it counts in the form's no-IP bucket");
  }
  if (env.FORM_CLIENT_GATE && env.FORM_GATE) {
    const g = await gateKeys(env, plugin, formId, address);
    if (!(await env.FORM_CLIENT_GATE.limit({ key: g.client })).success) return refuse2("form.rate", "", { "retry-after": "60" });
    if (g.form !== null && !(await env.FORM_GATE.limit({ key: g.form })).success) return refuse2("form.rate", "", { "retry-after": "60" });
  } else if (!warnedNoGate) {
    warnedNoGate = true;
    console.error("form endpoint: the rate limiting bindings FORM_CLIENT_GATE and FORM_GATE are missing; only the D1 counters limit posts");
  }
  const db = await database(env);
  const page = await db.prepare(
    "SELECT v.path AS path, v.forms AS forms, v.form_snapshots AS snapshots, pl.manifest AS manifest, (SELECT 1 FROM pages WHERE path = ?) AS thanks_live FROM pages p JOIN page_versions v ON v.id = p.version_id LEFT JOIN plugins pl ON pl.name = v.plugin WHERE p.version_id = ? AND v.plugin = ?"
  ).bind(claims.thanks, claims.versionId, plugin).first();
  if (!page || !JSON.parse(page.forms).includes(formId)) return refuse2("form.unknown");
  const snapshot = JSON.parse(page.snapshots).find((s) => s.id === formId);
  if (!snapshot || !await formStillValid(snapshot, page.manifest ? JSON.parse(page.manifest) : null)) return refuse2("form.unknown");
  const t = now();
  const keys2 = counterKeys(formLimits(env), formKey, client, t);
  const [, updRes] = await db.batch(counterStatements(db, keys2, { versionId: claims.versionId, plugin, formId }));
  const moved = updRes.results.length;
  if (moved !== keys2.length) {
    if (moved !== 0) console.error(`form endpoint: ${moved} of ${keys2.length} counters moved for ${formKey}; refused`);
    if (moved === 0 && !await db.prepare("SELECT 1 FROM pages WHERE version_id = ?").bind(claims.versionId).first()) return refuse2("form.unknown");
    return overLimit(env, db, keys2, plugin, formId, t);
  }
  const decl = snapshot.declaration;
  const known = /* @__PURE__ */ new Set([...decl.fields.map((f) => f.name), ...KERNEL_NAMES]);
  const problems = [];
  for (const k of values.keys()) if (!known.has(k)) return refuse2("form.malformed");
  const consent = values.get("_os_consent");
  if (consent !== void 0 && (consent !== "yes" || snapshot.consentText === null)) return refuse2("form.malformed");
  const answers = {};
  const contact2 = {};
  for (const f of decl.fields) {
    const raw = values.get(f.name);
    if (f.type === "checkbox") {
      if (raw !== void 0 && raw !== "yes") problems.push(`${f.label}: tick the box or leave it empty.`);
      else if (f.required && raw === void 0) problems.push(`${f.label}: this box must be ticked.`);
      else answers[f.name] = raw === "yes";
      continue;
    }
    const v = (raw ?? "").trim();
    if (v === "") {
      if (f.required) problems.push(`${f.label}: this is required.`);
      continue;
    }
    if (v.length > maxLengthOf(f)) problems.push(`${f.label}: at most ${maxLengthOf(f)} characters.`);
    else if (CONTROL2.test(v) || f.type !== "textarea" && /[\r\n\t]/.test(v)) problems.push(`${f.label}: holds characters that are not allowed.`);
    else if (f.type === "email" && !normalizeEmail(v)) problems.push(`${f.label}: this is not an email address.`);
    else if (f.type === "tel" && !normalizePhone(v)) problems.push(`${f.label}: a phone number has 7 to 15 digits.`);
    else if (f.type === "select" && !(f.options ?? []).includes(v)) problems.push(`${f.label}: choose one of the options.`);
    else {
      answers[f.name] = v;
      if (f.contactField) contact2[f.contactField] = v;
    }
  }
  const utm = {};
  for (const n of UTM_NAMES) {
    const v = values.get(n);
    if (v === void 0 || v === "") continue;
    if (v.length > UTM_MAX_CHARS || CONTROL2.test(v)) return refuse2("form.malformed");
    utm[n] = v;
  }
  if (problems.length === 0 && contact2.email === void 0 && contact2.phone === void 0) {
    const ways = decl.fields.filter((f) => f.contactField === "email" || f.contactField === "phone").map((f) => f.label);
    problems.push(`${ways.join(" or ")}: fill in at least one, so the business can reach you.`);
  }
  if (problems.length) return refuse2("form.invalid", problems.map((p) => `- ${p}
`).join(""));
  const consented = consent === "yes";
  const consentShown = consented ? `${snapshot.consentText}
${snapshot.identityLine ?? ""}` : null;
  const entryFor = (differences) => ({
    formId,
    pagePath: page.path,
    pageVersionId: claims.versionId,
    values: answers,
    utm,
    consent: consented,
    ...differences.length ? { differences } : {}
  });
  const worst = [
    `submitted name ${contact2.name ?? ""}, stored name ${"".repeat(200)}`,
    `submitted email ${contact2.email ?? ""}, stored email ${'"'.repeat(254)}`,
    `submitted phone ${contact2.phone ?? ""} (it belongs to another contact), stored phone ${"0".repeat(16)}`
  ];
  if (JSON.stringify(entryFor(worst)).length > ENTRY_MAX_CHARS) return refuse2("form.entry-too-large");
  const who = await publicFormContact(env, plugin, { ...contact2, tags: decl.tags ?? [] });
  const data = entryFor(who.differences.map((d) => d.note));
  await appendHistory(env, plugin, who.contactId, { kind: "form.submitted", summary: `Form ${decl.title} sent from the page ${page.path}`.slice(0, 1e3), data }, null, "form");
  if (consentShown !== null) {
    await db.prepare("INSERT INTO consents (id, contact_id, purpose, text, text_sha256, method, plugin, form_id, page_path, page_version_id, given_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), who.contactId, decl.consent.purpose, consentShown, await sha256Hex(consentShown), "given through a public form, not confirmed", plugin, formId, page.path, claims.versionId, new Date(t).toISOString()).run();
  }
  if (decl.event) {
    try {
      await emitEvent(env, plugin, decl.event, { contactId: who.contactId, formId, pagePath: page.path, values: { kind: "untrusted_data", value: answers, source: "form" }, utm: { kind: "untrusted_data", value: utm, source: "form" }, consent: consented }, plugin, null);
    } catch (err) {
      console.error(`form endpoint: the event ${decl.event} of ${formKey} was not emitted: ${errorMessage(err)}`);
    }
  }
  return thanks(page.thanks_live ? claims.thanks : "");
}
async function overLimit(env, db, keys2, plugin, formId, now) {
  const rows = await counterRows(db, keys2);
  const hit = rows.filter((r) => r.n >= r.lim);
  const retry = Math.max(1, ...hit.map((r) => Math.ceil((r.ends_at - now) / 1e3)));
  if (hit.some((r) => r.key.startsWith("fh:") || r.key.startsWith("fd:"))) {
    try {
      const day = Math.floor(now / 864e5) * 864e5;
      const r = await db.prepare("INSERT OR IGNORE INTO form_counters (key, window_start, lim, n, ends_at) VALUES (?, ?, 1, 1, ?)").bind(`notice:${plugin}/${formId}`, day, day + 864e5).run();
      if (r.meta.changes > 0) {
        const which = hit.some((r2) => r2.key.startsWith("fd:")) ? "daily" : "hourly";
        await notifyTeam(env, "core", {
          title: `The form ${formId} reached its ${which} limit`,
          body: `The form ${formId} of plugin ${plugin} received as many submissions as its ${which} limit allows, so further submissions are refused until the limit resets. This can be a flood of automated posts. You get this notice at most once a day per form.`
        });
      }
    } catch (err) {
      console.error(`form endpoint: could not send the limit notice for ${plugin}/${formId}: ${errorMessage(err)}`);
    }
  }
  if (hit.some((r) => r.key === DEPLOY_DAY_KEY)) {
    try {
      const day = Math.floor(now / 864e5) * 864e5;
      const r = await db.prepare("INSERT OR IGNORE INTO form_counters (key, window_start, lim, n, ends_at) VALUES (?, ?, 1, 1, ?)").bind(DEPLOY_NOTICE_KEY, day, day + 864e5).run();
      if (r.meta.changes > 0) {
        const lim = hit.find((r2) => r2.key === DEPLOY_DAY_KEY).lim;
        await notifyTeam(env, "core", {
          title: "Public forms reached the daily limit",
          body: `Your public forms together received ${lim.toLocaleString("en-US")} submissions today (UTC), the most this workspace accepts in a day, so every form refuses further submissions until midnight UTC. This can be a flood of automated posts. You get this notice at most once a day.`
        });
      }
    } catch (err) {
      console.error(`form endpoint: could not send the daily limit notice: ${errorMessage(err)}`);
    }
  }
  return refuse2("form.rate", "", { "retry-after": String(retry) });
}

// worker/kernel/pages.ts
var PUBLISH_SCOPE = "pages.publish";
var DRAFT_PREVIEW_TTL_MS = 60 * 60 * 1e3;
var PREVIEW_LINK_TTL_MS = 15 * 60 * 1e3;
var MAX_DRAFT_PREVIEWS = 20;
var MAX_HIDDEN_LISTED = 200;
var PUBLIC_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"];
var problem = (code, message, where) => ({ code, message, where });
var PageInputError = class extends Error {
};
async function getBusinessIdentity(env) {
  const db = await database(env);
  const r = await db.prepare("SELECT name, address, updated_at, updated_by FROM business_identity WHERE id = 1").first();
  return r ? { name: r.name, address: r.address, updatedAt: r.updated_at, updatedBy: r.updated_by } : null;
}
async function setBusinessIdentity(env, input, by) {
  const one = (field, max) => {
    const v = input[field];
    if (typeof v !== "string" || v.trim() === "" || v.length > max) throw new PageInputError(`${field} must be 1 to ${max} characters.`);
    if (hiddenChars(v, { newlines: false }).length) throw new PageInputError(`${field} is one line of text with no hidden or control characters.`);
    return v.trim();
  };
  for (const k of Object.keys(input)) if (k !== "name" && k !== "address") throw new PageInputError(`unknown field ${k}`);
  const name = one("name", 200);
  const address = one("address", 500);
  const db = await database(env);
  const now = (/* @__PURE__ */ new Date()).toISOString();
  await db.prepare("INSERT INTO business_identity (id, name, address, updated_at, updated_by) VALUES (1, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name, address = excluded.address, updated_at = excluded.updated_at, updated_by = excluded.updated_by").bind(name, address, now, by.userId).run();
  return { name, address, updatedAt: now, updatedBy: by.userId };
}
var fromVersion = (r) => ({
  path: r.path,
  plugin: r.plugin,
  versionId: r.id,
  title: r.title,
  description: r.description,
  fragment: r.fragment,
  css: r.css,
  document: r.document,
  styleHash: r.style_hash,
  assets: JSON.parse(r.assets),
  forms: JSON.parse(r.forms),
  formSnapshots: JSON.parse(r.form_snapshots ?? "[]"),
  manifest: r.plugin_manifest ? JSON.parse(r.plugin_manifest) : null,
  approvalId: r.approval_id,
  approvedBy: r.approved_by,
  publishedAt: r.published_at
});
var LIVE_SQL = "SELECT v.*, pl.manifest AS plugin_manifest FROM pages p JOIN page_versions v ON v.id = p.version_id LEFT JOIN plugins pl ON pl.name = v.plugin";
function liveAssetStatements(db, path) {
  return [
    db.prepare("DELETE FROM live_page_assets WHERE path = ?").bind(path),
    db.prepare(
      "INSERT OR IGNORE INTO live_page_assets (asset_id, path, sha256) SELECT json_extract(j.value, '$.assetId'), p.path, json_extract(j.value, '$.sha256') FROM pages p JOIN page_versions v ON v.id = p.version_id JOIN json_each(v.assets) j WHERE p.path = ?"
    ).bind(path)
  ];
}
async function livePage(env, path) {
  const db = await database(env);
  const r = await db.prepare(`${LIVE_SQL} WHERE p.path = ?`).bind(path).first();
  return r ? fromVersion(r) : null;
}
async function livePages(env, filter = {}) {
  const db = await database(env);
  const q = filter.plugin === void 0 ? db.prepare(`${LIVE_SQL} ORDER BY p.path`) : db.prepare(`${LIVE_SQL} WHERE p.plugin = ? ORDER BY p.path`).bind(filter.plugin);
  return (await q.all()).results.map(fromVersion);
}
async function unpublishPage(env, path, by) {
  if (typeof path !== "string") return null;
  const page = await livePage(env, path);
  if (!page) return null;
  if ("plugin" in by && page.plugin !== by.plugin) return null;
  const who = "userId" in by ? by.userId : `plugin:${by.plugin}`;
  const db = await database(env);
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const [del] = await db.batch([
    // Only the version that was live when read: a publish in between wins.
    db.prepare("DELETE FROM pages WHERE path = ? AND version_id = ?").bind(path, page.versionId),
    db.prepare("UPDATE page_versions SET unpublished_at = ?, unpublished_by = ? WHERE id = ? AND unpublished_at IS NULL AND NOT EXISTS (SELECT 1 FROM pages WHERE version_id = ?)").bind(now, who, page.versionId, page.versionId),
    ...liveAssetStatements(db, path)
  ]);
  if (del.meta.changes === 0) return null;
  try {
    const message = "userId" in by ? `workspace user ${by.userId}` : `the plugin, in an action run by workspace user ${by.actor}`;
    await pluginLog(env, page.plugin, "page.unpublished", `The page at ${path} was taken down by ${message}.`, { path, versionId: page.versionId, by: who, ..."actor" in by ? { actor: by.actor } : {} });
  } catch (err) {
    console.error(`could not log the unpublish of ${path}: ${errorMessage(err)}`);
  }
  return page;
}
async function storeProblems(env, plugin, page) {
  const out = [];
  const holder = await livePage(env, page.path);
  if (holder && holder.plugin !== plugin) out.push(problem("page.path-taken", `Another plugin (${holder.plugin}) has a live page at ${page.path}. A plugin can only replace its own pages.`, "path"));
  const declared = new Map(formsOf(await plugins(env, plugin).manifest()).map((f) => [f.id, f]));
  const placed = page.forms.map((id) => ({ id, form: declared.get(id) }));
  for (const { id, form } of placed) {
    if (!form) out.push(problem("page.form-unknown", `<os-form ref="${id}"> places a form this plugin does not declare under public.forms in its manifest.`, `form ${id}`));
  }
  const identity = placed.some((p) => p.form?.consent) ? await getBusinessIdentity(env) : null;
  if (placed.some((p) => p.form?.consent) && !identity) {
    out.push(problem("page.identity-missing", "This page has a form that asks for consent. An Owner must first fill in the business name and address in the workspace settings; the kernel shows them under every consent form.", "forms"));
  }
  for (const s of page.formSnapshots ?? []) {
    const form = declared.get(s.id);
    if (!form) continue;
    const line = form.consent && identity ? identityLine(identity) : null;
    if (await declarationHash(form) !== s.hash || line !== s.identityLine) {
      out.push(problem("page.form-changed", `The form ${s.id} or the business name and address under it changed after this page was checked, so the page no longer shows the form as it is now. Ask for the page to be published again.`, `form ${s.id}`));
    }
  }
  const thanks2 = placed.flatMap(({ form }) => form?.thanksPath !== void 0 && form.thanksPath !== page.path ? [form.thanksPath] : []);
  const liveThanks = await liveSet(env, thanks2);
  for (const { id, form } of placed) {
    const t = form?.thanksPath;
    if (t === void 0 || t === page.path) continue;
    if (!liveThanks.has(t)) out.push(problem("page.thanks-path", `The form ${id} sends visitors to ${t} after they submit it, and no page is live there. Publish that page first.`, `form ${id}`));
  }
  return out;
}
async function pageAssets(env, ids) {
  const assets = [];
  const problems = [];
  if (ids.length === 0) return { assets, problems };
  const db = await database(env);
  for (const id of ids) {
    const r = await db.prepare("SELECT content_type, bytes FROM assets WHERE id = ?").bind(id).first();
    if (!r) {
      problems.push(problem("page.asset", `No uploaded file has the id ${id}.`, `asset ${id}`));
      continue;
    }
    if (!PUBLIC_IMAGE_TYPES.includes(r.content_type)) {
      problems.push(problem("page.asset", `The file ${id} is ${r.content_type}. Only PNG, JPEG, GIF, WebP and AVIF images can be shown on a public page.`, `asset ${id}`));
      continue;
    }
    const bytes = new Uint8Array(r.bytes instanceof ArrayBuffer ? r.bytes : new Uint8Array(r.bytes).buffer);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    assets.push({ assetId: id, contentType: r.content_type, sha256: [...digest].map((b) => b.toString(16).padStart(2, "0")).join("") });
  }
  return { assets, problems };
}
async function preparePage(env, plugin, input) {
  const pure = await checkPageInput(env, input);
  if (!pure.ok) return pure;
  const { assetIds, ...rest } = pure.page;
  const { assets, problems } = await pageAssets(env, assetIds);
  problems.push(...await storeProblems(env, plugin, rest));
  if (problems.length) return { ok: false, problems };
  if (rest.forms.length === 0) return { ok: true, page: { ...rest, assets, formSnapshots: [] } };
  const declared = new Map(formsOf(await plugins(env, plugin).manifest()).map((f) => [f.id, f]));
  const identity = await getBusinessIdentity(env);
  const r = await renderPageForms({ document: rest.document, forms: rest.forms, plugin, origin: new URL(rest.url).origin, declared, identity });
  if (new TextEncoder().encode(r.document).length > DOCUMENT_MAX_BYTES) {
    return { ok: false, problems: [problem("page.too-large", `The page is too large once its forms are written out: the document can be at most ${DOCUMENT_MAX_BYTES / 1024} KiB.`, "html")] };
  }
  return { ok: true, page: { ...rest, assets, document: r.document, formSnapshots: r.snapshots } };
}
async function publishFromTicket(env, plugin, approvalId, page, by) {
  const problems = await storeProblems(env, plugin, page);
  if (problems.length) return { ok: false, problems };
  const db = await database(env);
  const id = crypto.randomUUID();
  const now = (/* @__PURE__ */ new Date()).toISOString();
  await db.batch([
    db.prepare(
      "INSERT INTO page_versions (id, path, plugin, title, description, fragment, css, document, style_hash, assets, forms, links, approval_id, approved_by, published_at, form_snapshots) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(id, page.path, plugin, page.title, page.description, page.fragment, page.css, page.document, page.styleHash, JSON.stringify(page.assets), JSON.stringify(page.forms), JSON.stringify(page.links), approvalId, by.userId, now, JSON.stringify(page.formSnapshots ?? [])),
    // One live page per path, and only the plugin that holds it may replace it.
    db.prepare("INSERT INTO pages (path, plugin, version_id, published_at) VALUES (?, ?, ?, ?) ON CONFLICT (path) DO UPDATE SET version_id = excluded.version_id, published_at = excluded.published_at WHERE pages.plugin = excluded.plugin").bind(page.path, plugin, id, now),
    ...liveAssetStatements(db, page.path)
  ]);
  const live = await livePage(env, page.path);
  if (!live || live.versionId !== id) {
    await db.prepare("DELETE FROM page_versions WHERE id = ? AND NOT EXISTS (SELECT 1 FROM pages WHERE version_id = ?)").bind(id, id).run();
    return { ok: false, problems: [problem("page.path-taken", `Another plugin published a page at ${page.path} first.`, "path")] };
  }
  return { ok: true, versionId: id, path: page.path, url: page.url };
}
async function pagePayload(env, approvalId, plugin, page) {
  const live = await livePage(env, page.path);
  const declared = new Map(formsOf(await plugins(env, plugin).manifest()).map((f) => [f.id, f]));
  const forms = page.forms.map((id) => ({ id, declaration: declared.get(id) ?? null }));
  const sameSite = [...new Set(page.links.flatMap((l) => l.kind === "same-site" ? [new URL(l.path, "https://x.invalid").pathname] : []))];
  const livePaths = await liveSet(env, sameSite);
  const notPublished = sameSite.filter((p) => p !== page.path && !livePaths.has(p));
  const identity = forms.some((f) => f.declaration?.consent) ? await getBusinessIdentity(env) : null;
  const hidden = hiddenCharacters(page);
  return {
    kind: "page_publish",
    url: page.url,
    path: page.path,
    title: page.title,
    description: page.description,
    document: page.document,
    fragment: page.fragment,
    css: page.css,
    links: page.links,
    offSiteHosts: page.offSiteHosts,
    sameSiteNotPublished: notPublished.sort(),
    assets: page.assets,
    forms,
    ...identity ? { businessIdentity: { name: identity.name, address: identity.address } } : {},
    live: live ? { plugin: live.plugin, title: live.title, description: live.description, fragment: live.fragment, css: live.css, document: live.document, approvalId: live.approvalId, publishedAt: live.publishedAt } : null,
    // At most 200 listed, with the total, so the card can say "and N more".
    hiddenCharacters: hidden.slice(0, MAX_HIDDEN_LISTED),
    hiddenCharacterCount: hidden.length,
    preview: `/api/pages/preview/${approvalId}`
  };
}
function hiddenCharacters(page) {
  const out = [];
  const fields = [["title", page.title], ["description", page.description], ["html", page.fragment], ["css", page.css], ...(page.formSnapshots ?? []).flatMap(snapshotTexts)];
  for (const [field, text] of fields) {
    if (text === null) continue;
    for (const p of hiddenPositions(text)) out.push({ field, line: p.line, column: p.column, marker: p.marker });
  }
  return out;
}
async function liveSet(env, paths) {
  const unique = [...new Set(paths)];
  if (unique.length === 0) return /* @__PURE__ */ new Set();
  const db = await database(env);
  const rows = (await db.prepare("SELECT path FROM pages WHERE path IN (SELECT value FROM json_each(?))").bind(JSON.stringify(unique)).all()).results;
  return new Set(rows.map((r) => r.path));
}
var MAX_PENDING_PUBLISH = 5;
async function createDraftPreview(env, plugin, createdBy, page) {
  const db = await database(env);
  const now = Date.now();
  const id = crypto.randomUUID();
  await db.batch([
    db.prepare("DELETE FROM page_previews WHERE expires_at <= ?").bind(new Date(now).toISOString()),
    db.prepare("INSERT INTO page_previews (id, plugin, created_by, path, url, document, assets, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(id, plugin, createdBy, page.path, page.url, page.document, JSON.stringify(page.assets), new Date(now).toISOString(), new Date(now + DRAFT_PREVIEW_TTL_MS).toISOString()),
    db.prepare("DELETE FROM page_previews WHERE plugin = ? AND id NOT IN (SELECT id FROM page_previews WHERE plugin = ? ORDER BY created_at DESC, id DESC LIMIT ?)").bind(plugin, plugin, MAX_DRAFT_PREVIEWS)
  ]);
  return id;
}
async function draftPreview(env, id) {
  if (!UUID.test(id)) return null;
  const db = await database(env);
  const r = await db.prepare("SELECT * FROM page_previews WHERE id = ? AND expires_at > ?").bind(id, (/* @__PURE__ */ new Date()).toISOString()).first();
  return r ? { id: r.id, plugin: r.plugin, createdBy: r.created_by, path: r.path, url: r.url, document: r.document, assets: JSON.parse(r.assets), expiresAt: r.expires_at } : null;
}
async function listDraftPreviews(env, viewer) {
  const db = await database(env);
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const cols = "SELECT id, plugin, path, created_by, created_at, expires_at FROM page_previews WHERE expires_at > ?";
  const q = viewer.role === "owner" ? db.prepare(`${cols} ORDER BY created_at DESC, id DESC`).bind(now) : db.prepare(`${cols} AND created_by = ? ORDER BY created_at DESC, id DESC`).bind(now, viewer.id);
  const { results } = await q.all();
  return results.map((r) => ({ id: r.id, plugin: r.plugin, path: r.path, createdBy: r.created_by, createdAt: r.created_at, expiresAt: r.expires_at, preview: previewBase("p", r.id) }));
}
var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
var previewBase = (kind, id) => kind === "t" ? `/api/pages/preview/${id}` : `/api/pages/preview/p/${id}`;
var LINK_KEY_LABEL = "opensignoff-preview-image-v1";
var keys = /* @__PURE__ */ new Map();
function linkKey(env) {
  const secret = env.VAULT_KEY?.trim();
  if (!secret) return Promise.reject(new Error("the vault key (VAULT_KEY) is not configured; preview image links cannot be signed"));
  let p = keys.get(secret);
  if (!p) {
    p = (async () => {
      const base = await crypto.subtle.importKey("raw", unb64(secret), "HKDF", false, ["deriveKey"]);
      return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode(LINK_KEY_LABEL) }, base, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign", "verify"]);
    })();
    p.catch(() => keys.delete(secret));
    keys.set(secret, p);
  }
  return p;
}
var linkMessage = (kind, id, assetId, exp) => new TextEncoder().encode(`${kind}:${id}:${assetId}:${exp}`);
var b64url3 = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function unb64url2(s) {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return null;
  try {
    return unb64(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - s.length % 4) % 4));
  } catch {
    return null;
  }
}
async function signImageLink(env, kind, id, assetId, exp) {
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await linkKey(env), linkMessage(kind, id, assetId, exp)));
  return `${exp}.${b64url3(sig)}`;
}
async function verifyImageLink(env, kind, id, assetId, token, now = Date.now()) {
  const m = /^(\d{1,15})\.([A-Za-z0-9_-]{1,100})$/.exec(token ?? "");
  if (!m) return false;
  const exp = Number(m[1]);
  if (!(exp > now) || exp > now + PREVIEW_LINK_TTL_MS + 6e4) return false;
  const sig = unb64url2(m[2]);
  if (!sig) return false;
  return crypto.subtle.verify("HMAC", await linkKey(env), sig, linkMessage(kind, id, assetId, exp));
}
var IMG_SRC = new RegExp(`(<img\\b[^>]*?\\ssrc=")${ASSET_PATH.replace(/\//g, "\\/")}([0-9a-f-]{36})"`, "g");
var CSS_URL = new RegExp(`url\\(${ASSET_PATH.replace(/\//g, "\\/")}([0-9a-f-]{36})\\)`, "g");
async function previewResponse(env, o) {
  const exp = Date.now() + PREVIEW_LINK_TTL_MS;
  const base = previewBase(o.kind, o.id);
  const ids = /* @__PURE__ */ new Set();
  for (const m of o.document.matchAll(IMG_SRC)) ids.add(m[2]);
  const start = o.document.indexOf("<style>");
  const end = o.document.indexOf("</style>", start);
  const style = start >= 0 && end > start ? o.document.slice(start + "<style>".length, end) : "";
  for (const m of style.matchAll(CSS_URL)) ids.add(m[1]);
  const links = /* @__PURE__ */ new Map();
  for (const id of ids) links.set(id, `${base}/a/${id}?t=${await signImageLink(env, o.kind, o.id, id, exp)}`);
  const newStyle = style.replace(CSS_URL, (_m, id) => `url(${links.get(id)})`);
  let doc = start >= 0 && end > start ? o.document.slice(0, start + "<style>".length) + newStyle + o.document.slice(end) : o.document;
  doc = doc.replace(IMG_SRC, (_m, head, id) => `${head}${links.get(id).replace(/&/g, "&amp;")}"`);
  const publicOrigin = new URL(o.pageUrl).origin;
  const csp = [
    "default-src 'none'",
    `img-src ${o.appOrigin}${base}/a/`,
    `style-src ${await styleHash(newStyle)}`,
    `form-action ${publicOrigin}/_os/f/`,
    "base-uri 'none'",
    "frame-ancestors 'self'",
    "sandbox"
  ].join("; ");
  return new Response(doc, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": csp,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
      "cache-control": "no-store"
    }
  });
}
function bundleForms(b) {
  try {
    return new Map(formsOf(JSON.parse(b?.["manifest.json"] ?? "null")).map((f) => [f.id, canonicalJson3(f)]));
  } catch {
    return /* @__PURE__ */ new Map();
  }
}
async function affectedPages(env, plugin, installed, next) {
  const kept = bundleForms(next);
  const removed = [...bundleForms(installed)].filter(([id, json]) => kept.get(id) !== json).map(([id]) => id);
  if (removed.length === 0) return [];
  return (await livePages(env, { plugin })).map((p) => ({ path: p.path, forms: p.forms.filter((f) => removed.includes(f)) })).filter((p) => p.forms.length > 0);
}

// worker/kernel/time.ts
var UNIT_MS = { second: 1e3, minute: 6e4, hour: 36e5, day: 864e5, week: 6048e5 };
function parseDuration(text) {
  if (typeof text !== "string") return null;
  const m = /^([1-9][0-9]{0,3}) (second|minute|hour|day|week)s?$/.exec(text);
  return m ? Number(m[1]) * UNIT_MS[m[2]] : null;
}
var DAY_MS = UNIT_MS.day;
function testSleepMs(ms, env) {
  if (env.SPIKE_ROUTES !== "1" || env.TEST_TIME_SCALE === void 0) return ms;
  const scale = Number(env.TEST_TIME_SCALE);
  if (!Number.isFinite(scale) || scale <= 1) return ms;
  return Math.max(1e3, Math.round(ms / scale));
}
var MAX_WAIT_MS = 365 * DAY_MS;
var FIELDS = [
  { min: 0, max: 59 },
  // minute
  { min: 0, max: 23 },
  // hour
  { min: 1, max: 31 },
  // day of month
  { min: 1, max: 12 },
  // month
  { min: 0, max: 7 }
  // day of week, 0 and 7 are Sunday
];
function parseField(text, f) {
  const out = /* @__PURE__ */ new Set();
  for (const part of text.split(",")) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    let lo = f.min;
    let hi = f.max;
    if (m[1] !== "*") {
      lo = Number(m[2]);
      hi = m[3] !== void 0 ? Number(m[3]) : m[4] !== void 0 ? f.max : lo;
    }
    const step = m[4] !== void 0 ? Number(m[4]) : 1;
    if (lo < f.min || hi > f.max || lo > hi || step < 1) return null;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}
function cronMatches(schedule, at) {
  const parts = schedule.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const sets = parts.map((p, i) => parseField(p, FIELDS[i]));
  if (sets.some((s) => s === null)) return false;
  const [min, hour, dom, mon, dow] = sets;
  if (dow.has(7)) dow.add(0);
  const domStar = parts[2] === "*";
  const dowStar = parts[4] === "*";
  const dayOk = domStar && dowStar ? true : domStar ? dow.has(at.getUTCDay()) : dowStar ? dom.has(at.getUTCDate()) : dom.has(at.getUTCDate()) || dow.has(at.getUTCDay());
  return min.has(at.getUTCMinutes()) && hour.has(at.getUTCHours()) && mon.has(at.getUTCMonth() + 1) && dayOk;
}
function isWaitTimeout(err) {
  const e = err;
  if (typeof e?.message !== "string") return false;
  return e.name === "WorkflowTimeoutError" || /^WorkflowTimeoutError: Execution timed out after \d+ms$/.test(e.message);
}

// worker/kernel/approvals.ts
var DEFAULT_EXPIRY_MS = 30 * DAY_MS;
function requesterOf(r) {
  if (r.requested_by) return r.requested_by;
  if (r.plugin !== CORE_REQUESTER) return null;
  const id = JSON.parse(r.request)?.requestedBy?.userId;
  return typeof id === "string" ? id : null;
}
var fromRow = (r) => ({
  approvalId: r.id,
  plugin: r.plugin,
  scope: r.scope,
  title: r.title,
  request: JSON.parse(r.request),
  state: r.state,
  createdAt: r.created_at,
  expiresAt: r.expires_at ?? new Date(Date.parse(r.created_at) + DEFAULT_EXPIRY_MS).toISOString(),
  ...r.approver ? { approver: { userId: r.approver } } : {},
  ...requesterOf(r) ? { requestedBy: { userId: requesterOf(r) } } : {},
  ...r.run_by ? { runBy: { userId: r.run_by } } : {},
  ...r.decided_at ? { decidedAt: r.decided_at } : {},
  ...r.decided_by ? { decidedBy: { userId: r.decided_by } } : {},
  ...r.comment !== null ? { comment: { kind: "untrusted_text", text: r.comment, source: "approver_comment" } } : {},
  ...r.result !== null ? { result: JSON.parse(r.result) } : {}
});
function toStatus(a) {
  return {
    approvalId: a.approvalId,
    state: a.state,
    scope: a.scope,
    createdAt: a.createdAt,
    ...a.decidedAt ? { decidedAt: a.decidedAt } : {},
    ...a.decidedBy ? { decidedBy: a.decidedBy } : {},
    ...a.comment ? { comment: a.comment } : {},
    ...a.result ? { result: a.result } : {}
  };
}
var ApprovalQueue = class extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY, plugin TEXT NOT NULL, scope TEXT NOT NULL, title TEXT NOT NULL, request TEXT NOT NULL,
        state TEXT NOT NULL, created_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT, comment TEXT, result TEXT
      );
      CREATE INDEX IF NOT EXISTS approvals_plugin ON approvals (plugin, created_at);
    `);
    const cols = new Set(ctx.storage.sql.exec("PRAGMA table_info(approvals)").toArray().map((c) => c.name));
    if (!cols.has("expires_at")) ctx.storage.sql.exec("ALTER TABLE approvals ADD COLUMN expires_at TEXT");
    if (!cols.has("approver")) ctx.storage.sql.exec("ALTER TABLE approvals ADD COLUMN approver TEXT");
    if (!cols.has("requested_by")) ctx.storage.sql.exec("ALTER TABLE approvals ADD COLUMN requested_by TEXT");
    if (!cols.has("run_by")) ctx.storage.sql.exec("ALTER TABLE approvals ADD COLUMN run_by TEXT");
    this.backfillRequesters();
  }
  // Tickets created before issue #27 kept the requester inside the request.
  // Copied into the column, so the guard in decide() covers them too. Runs on
  // every start; it touches only rows still missing the column.
  backfillRequesters() {
    this.ctx.storage.sql.exec(
      "UPDATE approvals SET requested_by = json_extract(request, '$.requestedBy.userId') WHERE requested_by IS NULL AND plugin = 'core' AND json_type(request, '$.requestedBy.userId') = 'text'"
    );
  }
  // Test routes only (issue #31): resets this object, so the next call runs
  // the constructor again, as after an eviction or a deploy.
  restartForTest() {
    this.ctx.abort("restart for test");
  }
  // Stores the ticket and starts its Workflow (expiry, notifications, telling
  // the plugin). If the Workflow cannot start, the ticket is removed again:
  // a ticket that can never expire or be announced is not created.
  // `maxPending`: refuse (PENDING_LIMIT_ERROR) when this plugin already has
  // that many pending tickets of this scope. Checked and inserted with no
  // await in between, so two calls cannot both take the last place.
  async create(input) {
    if (input.maxPending !== void 0) {
      const { n } = this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM approvals WHERE plugin = ? AND scope = ? AND state = 'pending'", input.plugin, input.scope).one();
      if (n >= input.maxPending) throw new Error(`${PENDING_LIMIT_ERROR}: ${n}`);
    }
    const id = crypto.randomUUID();
    const now = Date.now();
    const expiresAt = new Date(now + (input.expiresInMs ?? DEFAULT_EXPIRY_MS)).toISOString();
    this.ctx.storage.sql.exec(
      "INSERT INTO approvals (id, plugin, scope, title, request, state, created_at, expires_at, approver, requested_by, run_by) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)",
      id,
      input.plugin,
      input.scope,
      input.title,
      JSON.stringify(input.request),
      new Date(now).toISOString(),
      expiresAt,
      input.approver ?? null,
      input.requestedBy ?? null,
      input.runBy ?? null
    );
    try {
      await this.env.TICKETS.create({ id, params: { approvalId: id, expiresAt } });
    } catch (err) {
      this.ctx.storage.sql.exec("DELETE FROM approvals WHERE id = ?", id);
      throw new Error(`the approval could not be queued: ${errorMessage(err)}`);
    }
    return { status: "pending_approval", approvalId: id };
  }
  get(id) {
    const row = this.ctx.storage.sql.exec("SELECT * FROM approvals WHERE id = ?", id).toArray()[0];
    return row ? fromRow(row) : null;
  }
  // `pluginCreated` leaves out the kernel's own install and upgrade tickets.
  // `approver` keeps only tickets that name this user as approver.
  // `requester` keeps only tickets this user asked for (requested_by) or
  // whose send their action queued (run_by).
  list(filter = {}) {
    const where = [];
    const args = [];
    if (filter.plugin !== void 0) where.push("plugin = ?"), args.push(filter.plugin);
    if (filter.pluginCreated) where.push("scope NOT LIKE 'kernel.%'");
    if (filter.state !== void 0) where.push("state = ?"), args.push(filter.state);
    if (filter.approver !== void 0) where.push("approver = ?"), args.push(filter.approver);
    if (filter.requester !== void 0) where.push("(requested_by = ? OR run_by = ?)"), args.push(filter.requester, filter.requester);
    const limit = Math.min(Math.max(Number(filter.limit ?? 100) || 100, 1), 500);
    const order = filter.newestFirst ? "created_at DESC, id DESC" : "created_at, id";
    const sql = `SELECT * FROM approvals ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${order} LIMIT ${limit}`;
    return this.ctx.storage.sql.exec(sql, ...args).toArray().map(fromRow);
  }
  // Moves a pending ticket to a decision. `changed` is false when the ticket
  // was no longer pending (decided or expired): the caller must then perform
  // nothing. A ticket past its expiry cannot be decided even if its Workflow
  // has not expired it yet. The user who asked for a sign-off cannot approve
  // it (issue #27); the API route refuses that first with a clear error, and
  // this guard holds for every other caller.
  decide(id, decision, by, comment) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const { rowsWritten } = this.ctx.storage.sql.exec(
      "UPDATE approvals SET state = ?, decided_at = ?, decided_by = ?, comment = ? WHERE id = ? AND state = 'pending' AND (expires_at IS NULL OR expires_at > ?) AND NOT (? = 'approved' AND requested_by IS NOT NULL AND requested_by = ?)",
      decision,
      now,
      by.userId,
      comment ?? null,
      id,
      now,
      decision,
      by.userId
    );
    return { changed: rowsWritten > 0, approval: this.get(id) };
  }
  // No reply: called by the ticket's Workflow when its wait times out. Only
  // a pending ticket whose time is up (a few seconds of clock slack) expires.
  expire(id) {
    const now = Date.now();
    const { rowsWritten } = this.ctx.storage.sql.exec(
      "UPDATE approvals SET state = 'expired', decided_at = ? WHERE id = ? AND state = 'pending' AND expires_at <= ?",
      new Date(now).toISOString(),
      id,
      new Date(now + 5e3).toISOString()
    );
    return { changed: rowsWritten > 0, approval: this.get(id) };
  }
  setResult(id, result) {
    this.ctx.storage.sql.exec("UPDATE approvals SET result = ? WHERE id = ? AND state = 'approved' AND result IS NULL", JSON.stringify(result), id);
    return this.get(id);
  }
};
var isKernelScope = (scope) => scope.startsWith("kernel.");
var PENDING_LIMIT_ERROR = "pending-limit";
var approvalQueue = (env) => env.APPROVAL_QUEUE.getByName("workspace");
function mayDecide(user, a) {
  if (user.role === "owner") return true;
  return a.scope === "approvals.request" && a.approver?.userId === user.id;
}
var CORE_REQUESTER = "core";
var requestedBy = (user, a) => a.requestedBy?.userId === user.id;
var ranBy = (user, a) => a.runBy?.userId === user.id;
var mayRead = (user, a) => mayDecide(user, a) || requestedBy(user, a) || ranBy(user, a);
var LIST_LIMIT = 200;
async function decidableApprovals(env, user, filter = {}) {
  const rows = await approvalQueue(env).list({ ...filter, newestFirst: true, limit: LIST_LIMIT, ...user.role !== "owner" ? { approver: user.id } : {} });
  return rows.filter((a) => mayDecide(user, a));
}
async function requestedApprovals(env, user, filter = {}) {
  const rows = await approvalQueue(env).list({ ...filter, newestFirst: true, limit: LIST_LIMIT, requester: user.id });
  return rows.filter((a) => requestedBy(user, a) || ranBy(user, a));
}
async function readableApprovals(env, user, filter = {}) {
  const out = await decidableApprovals(env, user, filter);
  const seen = new Set(out.map((a) => a.approvalId));
  for (const a of await requestedApprovals(env, user, filter)) if (!seen.has(a.approvalId)) out.push(a);
  out.sort((x, y) => x.createdAt < y.createdAt ? 1 : x.createdAt > y.createdAt ? -1 : x.approvalId < y.approvalId ? 1 : -1);
  return out.slice(0, LIST_LIMIT);
}
var FAILED_REASON = "The approved action did not complete.";
function failureOf(a) {
  const v = a.result?.value;
  if (!v || typeof v !== "object" || v.ok !== false) return void 0;
  const reason = typeof v.reason === "string" ? v.reason : FAILED_REASON;
  const error = typeof v.error === "string" && v.error !== reason ? v.error : void 0;
  return { reason, ...error !== void 0 ? { detail: pluginText(error) } : {} };
}
async function shellPayload(env, a) {
  const req = a.request;
  switch (a.scope) {
    case "notify.contact": {
      const s = req;
      return { kind: "contact_message", message: s.message, recipient: s.recipient };
    }
    case "http.write":
      return { kind: "http_send", request: req };
    case "approvals.request":
      return { kind: "request", title: req.title, items: req.items };
    case "kernel.install":
      return { kind: "plugin_install", next: req.bundle };
    case "kernel.upgrade": {
      const installed = await plugins(env, a.plugin).installed();
      const rb = req.rollback;
      const affected = await affectedPages(env, a.plugin, installed?.bundle, req.bundle);
      return {
        kind: "plugin_upgrade",
        installed: installed?.bundle ?? {},
        next: req.bundle,
        ...rb ? { rollback: { restoredVersion: rb.restoredVersion, fromVersion: rb.fromVersion, newerMigrations: rb.newerMigrations } } : {},
        ...affected.length ? { affectedPages: affected } : {}
      };
    }
    // Issue #76: the page exactly as it will be served, the page live at that
    // path now, the forms, links and images (docs/public.md section 6).
    case PUBLISH_SCOPE:
      return pagePayload(env, a.approvalId, a.plugin, req.page);
    default:
      return { kind: `unknown:${a.scope}` };
  }
}
async function toShell(env, a, viewer, opts = {}) {
  const lookups = opts.lookups ?? shellLookups();
  let payload = opts.summary && a.scope === PUBLISH_SCOPE ? pageSummary(a) : await shellPayload(env, a);
  const { plugin, requester, runner } = await shellPeople(env, a, viewer, lookups);
  if (a.scope === PUBLISH_SCOPE && viewer?.role !== void 0 && viewer.role !== "owner" && Array.isArray(payload.forms)) {
    payload = { ...payload, forms: payload.forms.map((f) => ({ id: f.id })) };
  }
  const approval = {
    approvalId: a.approvalId,
    state: a.state,
    scope: isKernelScope(a.scope) ? null : a.scope,
    plugin,
    createdAt: a.createdAt,
    expiresAt: a.expiresAt,
    ...a.decidedAt ? { decidedAt: a.decidedAt } : {},
    ...a.decidedBy ? { decidedBy: a.decidedBy } : {},
    ...a.comment ? { comment: a.comment.text } : {},
    ...requester ? { requestedBy: requester } : {},
    ...runner ? { runBy: runner } : {},
    payload,
    ...failureOf(a) ? { failure: failureOf(a) } : {}
  };
  return { approval, digest: await payloadDigest(payload) };
}
async function stillGranted(env, a) {
  const manifest = await plugins(env, a.plugin).manifest();
  if (!manifest) throw new Error(`plugin ${a.plugin} is not installed`);
  if (!effectiveScopes(manifest.scopes).includes(a.scope)) throw new Error(`plugin ${a.plugin} no longer holds ${a.scope}; nothing was performed`);
  return manifest;
}
var PerformFailure = class extends Error {
};
var PERFORMERS = {
  "kernel.install": async (env, a) => {
    const { bundle } = a.request;
    return plugins(env, a.plugin).install(bundle, { mode: "install", consent: true });
  },
  "kernel.upgrade": async (env, a) => {
    const { bundle, fromHash, rollback } = a.request;
    return plugins(env, a.plugin).install(bundle, { mode: "upgrade", consent: true, fromHash, ...rollback?.codeMigrations ? { codeMigrations: rollback.codeMigrations } : {} });
  },
  // Sends through an outbound channel to the recipient stored in the ticket.
  // No real provider is connected yet (notify.ts).
  "notify.contact": async (env, a) => {
    await stillGranted(env, a);
    return deliverContactMessage(env, a.plugin, a.approvalId, a.request);
  },
  // Sends exactly the stored (already normalized) request, after checking it
  // against the plugin's current manifest: scope, host and credential.
  "http.write": async (env, a) => {
    const manifest = await stillGranted(env, a);
    const { purpose: _purpose, ...stored } = a.request;
    const limit = gatewayTimeoutMs(env);
    try {
      const res = await gatewayFetch(env, a.plugin, manifest.http ?? null, stored, stored, limit);
      if (res.status >= 400) {
        const host = (() => {
          try {
            return new URL(stored.url).host;
          } catch {
            return "the other service";
          }
        })();
        const reason = `${host} answered ${res.status}. The request reached it but was not accepted; check there before asking again.`;
        return { ok: false, error: reason, reason, ...res };
      }
      return { ok: true, ...res };
    } catch (err) {
      if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
        const host = (() => {
          try {
            return new URL(stored.url).host;
          } catch {
            return "the other service";
          }
        })();
        throw new PerformFailure(`${host} did not answer within ${limit / 1e3} seconds. The request may still have reached it, so check there before asking again.`);
      }
      throw err;
    }
  },
  // The decision is the outcome; there is nothing to perform.
  "approvals.request": async () => ({ ok: true }),
  // Issue #76: the ticket's own serialized page becomes the live version at
  // its path, after the store checks run again (pages.ts publishFromTicket).
  [PUBLISH_SCOPE]: async (env, a) => {
    await stillGranted(env, a);
    const r = await publishFromTicket(env, a.plugin, a.approvalId, a.request.page, a.decidedBy ?? { userId: "unknown" });
    if (!r.ok) throw new PerformFailure(`The page was not published: ${r.problems.map((p) => p.message).join(" ")}`);
    return r;
  }
};
var FAILURE_NOTICE_QUIET_MS = 10 * 6e4;
var failureTitle = (plugin) => plugin === CORE_REQUESTER ? "An approved sign-off did not go through" : `An approved action of plugin ${plugin} did not go through`;
async function failureNoticeSentRecently(env, plugin) {
  try {
    const db = await database(env);
    const since = new Date(Date.now() - FAILURE_NOTICE_QUIET_MS).toISOString();
    return await db.prepare("SELECT 1 FROM notifications WHERE source = 'core' AND title = ? AND created_at > ? LIMIT 1").bind(failureTitle(plugin), since).first() !== null;
  } catch (err) {
    console.error(`could not read the failure throttle of plugin ${plugin}: ${errorMessage(err)}`);
    return false;
  }
}
async function notifyFailure(env, a, by, reason) {
  try {
    const owners = (await listUsers(env, { roles: ["owner"] })).filter((u) => u.active).map((u) => u.id);
    const approver = await getUser(env, by.userId);
    const involved = [];
    for (const id of [a.runBy?.userId, a.requestedBy?.userId]) {
      if (!id) continue;
      const u = await getUser(env, id);
      if (u && u.active) involved.push(u.id);
    }
    const to = [.../* @__PURE__ */ new Set([...approver && approver.active ? [approver.id] : [], ...owners, ...involved])];
    const who = a.plugin === CORE_REQUESTER ? "a sign-off a workspace user asked for" : `plugin ${a.plugin}`;
    await notifyUsers(env, "core", to, {
      title: failureTitle(a.plugin),
      body: `Sign-off ${a.approvalId} (${a.scope}) from ${who} was approved, but it did not go through: ${reason} Nothing will retry it; it needs a new sign-off. Further failures of the same plugin in the next 10 minutes are only in the inbox and the plugin's log.`,
      link: "#/approvals/all"
    });
  } catch (err) {
    console.error(`could not notify about the failure of approval ${a.approvalId}: ${errorMessage(err)}`);
  }
}
async function signalTicket(env, id) {
  try {
    await (await env.TICKETS.get(id)).sendEvent({ type: "decided", payload: {} });
  } catch (err) {
    console.error(`could not signal the workflow of approval ${id}: ${errorMessage(err)}`);
  }
}
async function decideApproval(env, id, decision, by, comment) {
  const queue = approvalQueue(env);
  const { changed, approval } = await queue.decide(id, decision, by, comment);
  if (!approval) return { status: 404, approval: null };
  if (!changed) return { status: 409, approval };
  if (decision !== "approved") {
    await signalTicket(env, id);
    return { status: 200, approval };
  }
  let value;
  try {
    const perform = PERFORMERS[approval.scope];
    value = perform ? await perform(env, approval) : { ok: false, error: `no performer for ${approval.scope}` };
  } catch (err) {
    const msg = errorMessage(err);
    value = err instanceof PerformFailure ? { ok: false, error: msg, reason: msg } : { ok: false, error: msg.length > 300 ? `${msg.slice(0, 300)} [cut]` : msg };
  }
  if (value && typeof value === "object" && value.ok === false && typeof value.error === "string") {
    const e = value.error;
    if (e.length > 300) value = { ...value, error: `${e.slice(0, 300)} [cut]` };
  }
  const failed = failureOf({ ...approval, result: { kind: "untrusted_data", value, source: "plugin" } });
  if (failed) {
    const quiet = await failureNoticeSentRecently(env, approval.plugin);
    try {
      await pluginLog(env, approval.plugin, "approval.failed", `Sign-off ${id} was approved, but it did not go through: ${failed.reason}`, { approvalId: id, scope: approval.scope, ...failed.detail ? { error: failed.detail } : {} });
    } catch (err) {
      console.error(`could not log the failure of approval ${id}: ${errorMessage(err)}`);
    }
    if (!quiet) await notifyFailure(env, approval, by, failed.reason);
  }
  const result = { kind: "untrusted_data", value, source: approval.scope === "http.write" ? "http" : "plugin" };
  const done = await queue.setResult(id, result);
  await signalTicket(env, id);
  return { status: 200, approval: done };
}

// worker/kernel/workflows.ts
import { WorkflowEntrypoint } from "cloudflare:workers";
var ONCE = { retries: { limit: 0, delay: 1e3 } };
var waitMs = (until) => Math.max(1e3, Math.min(MAX_WAIT_MS, Date.parse(until) - Date.now()));
async function adHocTitle(env, userId) {
  if (!userId) return "Sign-off requested by a workspace user";
  const u = await getUser(env, userId);
  const one = (x) => reveal(x, { newlines: false });
  return `Sign-off requested by workspace user ${one(u?.email ?? userId)}${u?.disabled ? " (this user is now disabled)" : ""}`;
}
var TicketWorkflow = class extends WorkflowEntrypoint {
  async run(event, step) {
    const { approvalId } = event.payload;
    const queue = approvalQueue(this.env);
    await step.do("notify approvers", ONCE, async () => {
      const a = await queue.get(approvalId);
      if (!a || a.state !== "pending") return 0;
      const to = a.approver ? [a.approver.userId] : (await listUsers(this.env, { roles: ["owner"] })).filter((u) => u.active).map((u) => u.id);
      return notifyUsers(this.env, "core", to, {
        // A ticket a workspace user asked for over MCP has plugin "core".
        // The requester is named the way the inbox card names them (issue
        // #31): by email, or the user id if the user is gone, with hidden
        // characters shown. Plain text; nothing the user typed as a name.
        title: a.plugin === CORE_REQUESTER ? await adHocTitle(this.env, a.requestedBy?.userId) : `Sign-off requested by plugin ${a.plugin}`,
        body: `Permission used: ${a.scope}. Open the approval inbox to see exactly what it asks for.`,
        link: "#/approvals"
      });
    });
    const timeout = await step.do("wait time", async () => waitMs(event.payload.expiresAt));
    try {
      await step.waitForEvent("wait for decision", { type: "decided", timeout });
    } catch (err) {
      if (!isWaitTimeout(err)) throw err;
      await step.do("expire", async () => (await queue.expire(approvalId)).changed);
    }
    const state = await step.do("read outcome", async () => (await queue.get(approvalId))?.state ?? "missing");
    await step.do("tell plugin", ONCE, async () => {
      const a = await queue.get(approvalId);
      if (!a || a.state === "pending" || isKernelScope(a.scope) || a.plugin === CORE_REQUESTER) return { called: false };
      try {
        return { called: await plugins(this.env, a.plugin).approvalDecided(toStatus(a)) };
      } catch (err) {
        return { called: false, error: errorMessage(err) };
      }
    });
    return { state };
  }
};
async function setPhase(env, id, phase, outcome) {
  const db = await database(env);
  await db.prepare("UPDATE workflow_runs SET phase = ?, outcome = COALESCE(?, outcome), updated_at = ? WHERE instance_id = ?").bind(phase, outcome === void 0 ? null : JSON.stringify(outcome), (/* @__PURE__ */ new Date()).toISOString(), id).run();
}
async function stillAllowed(env, plugin, workflow) {
  const m = await plugins(env, plugin).manifest();
  if (!m) return `plugin ${plugin} is not installed`;
  if (!effectiveScopes(m.scopes).includes("workflows.run")) return `plugin ${plugin} no longer holds workflows.run`;
  if (!(m.workflows ?? []).some((w) => w.name === workflow)) return `plugin ${plugin} no longer declares workflow ${workflow}`;
  return null;
}
async function runLog(env, plugin, kind, message, data) {
  try {
    await pluginLog(env, plugin, kind, message, data);
  } catch (err) {
    console.error(`could not write the run log of ${plugin}: ${errorMessage(err)}`);
  }
}
var PluginWorkflow = class extends WorkflowEntrypoint {
  async run(event, step) {
    const { plugin, workflow, steps, input } = event.payload;
    const cause = event.payload.cause ?? null;
    const id = event.instanceId;
    const n = steps.length;
    const where = (i) => `Workflow ${workflow}, step ${i + 1} of ${n}`;
    const log = (name, kind, message, data = {}) => step.do(name, async () => runLog(this.env, plugin, kind, message, { instanceId: id, workflow, ...data }));
    await log("log start", "workflow.started", `Workflow ${workflow} started with ${n} steps.`);
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      const blocked = await step.do(`check ${i}`, async () => stillAllowed(this.env, plugin, workflow));
      if (blocked !== null) {
        const out = { outcome: "stopped", step: i, reason: blocked };
        await step.do(`phase ${i} stopped`, async () => setPhase(this.env, id, "done", out));
        await log(`log ${i} stopped`, "workflow.stopped", `${where(i)}: stopped, because ${blocked}.`, { step: i + 1 });
        return out;
      }
      if ("sleep" in s) {
        await step.do(`phase ${i} sleeping`, async () => setPhase(this.env, id, "sleeping"));
        await log(`log ${i} sleep`, "workflow.waiting", `${where(i)}: waiting ${s.sleep}.`, { step: i + 1 });
        await step.sleep(`sleep ${i}`, testSleepMs(parseDuration(s.sleep) ?? 1e3, this.env));
        continue;
      }
      const r = await step.do(`call ${i} ${s.call}`, ONCE, async () => {
        await setPhase(this.env, id, "running");
        try {
          const res = await plugins(this.env, plugin).callAction(s.call, input, { origin: "workflow" }, cause);
          return res.ok ? {} : { failed: res.error };
        } catch (err) {
          return { failed: errorMessage(err) };
        }
      });
      if (r.failed !== void 0) {
        const out = { outcome: "failed", step: i, error: r.failed };
        await step.do(`phase ${i} failed`, async () => setPhase(this.env, id, "done", out));
        await log(`log ${i} failed`, "workflow.failed", `${where(i)}: action ${s.call} failed, so the workflow ended. The error is in the details.`, { step: i + 1, error: pluginText(r.failed) });
        return out;
      }
      await log(`log ${i} call`, "workflow.ran", `${where(i)}: ran action ${s.call}.`, { step: i + 1, action: s.call });
    }
    await step.do("phase done", async () => setPhase(this.env, id, "done", { outcome: "complete" }));
    await log("log done", "workflow.finished", `Workflow ${workflow} finished.`);
    return { outcome: "complete" };
  }
};
var WorkflowInputError = class extends Error {
};
async function startRun(env, plugin, declared, name, input, options, cause = null) {
  const wf = declared.find((w) => w.name === name);
  if (!wf) throw new WorkflowInputError(`workflow ${name} is not declared in the manifest of plugin ${plugin}`);
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new WorkflowInputError("input must be an object");
  if (JSON.stringify(input).length > 16384) throw new WorkflowInputError("input must be at most 16384 characters as JSON");
  if (options?.key !== void 0 && (typeof options.key !== "string" || options.key === "" || options.key.length > 200)) throw new WorkflowInputError("key must be 1 to 200 characters");
  const instanceId = options?.key !== void 0 ? `w-${await sha256(`${plugin}
${name}
${options.key}`)}` : `w-${crypto.randomUUID()}`;
  const db = await database(env);
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const ins = await db.prepare("INSERT OR IGNORE INTO workflow_runs (instance_id, plugin, workflow, phase, started_at, updated_at) VALUES (?, ?, ?, 'running', ?, ?)").bind(instanceId, plugin, name, now, now).run();
  if (ins.meta.changes === 0) return { instanceId };
  try {
    await env.PLUGIN_WORKFLOWS.create({ id: instanceId, params: { plugin, workflow: name, steps: wf.steps, input, cause } });
  } catch (err) {
    if (/already_exists|already exists/i.test(errorMessage(err))) return { instanceId };
    await db.prepare("DELETE FROM workflow_runs WHERE instance_id = ?").bind(instanceId).run();
    throw err;
  }
  return { instanceId };
}
async function ownRun(env, plugin, instanceId) {
  if (typeof instanceId !== "string") return null;
  const db = await database(env);
  return db.prepare("SELECT * FROM workflow_runs WHERE instance_id = ? AND plugin = ?").bind(instanceId, plugin).first();
}
async function runStatus(env, plugin, instanceId) {
  const row = await ownRun(env, plugin, instanceId);
  if (!row) return null;
  const st = (await (await env.PLUGIN_WORKFLOWS.get(row.instance_id)).status()).status;
  const parked = row.phase === "sleeping";
  const outcome = row.outcome === null ? null : JSON.parse(row.outcome);
  const endedBadly = outcome?.outcome === "failed" || outcome?.outcome === "stopped";
  const state = st === "complete" ? endedBadly ? "errored" : "complete" : st === "errored" ? "errored" : st === "terminated" ? "cancelled" : parked ? "waiting" : "running";
  return {
    instanceId: row.instance_id,
    workflow: row.workflow,
    state,
    startedAt: row.started_at,
    ...row.outcome !== null ? { outcome: JSON.parse(row.outcome) } : {}
  };
}
async function cancelRun(env, plugin, instanceId) {
  const row = await ownRun(env, plugin, instanceId);
  if (!row) throw new WorkflowInputError("no such workflow run for this plugin");
  await (await env.PLUGIN_WORKFLOWS.get(row.instance_id)).terminate();
  await setPhase(env, row.instance_id, "done", { outcome: "cancelled" });
  await runLog(env, plugin, "workflow.cancelled", `Workflow ${row.workflow} was cancelled by the plugin.`, { instanceId: row.instance_id, workflow: row.workflow });
}
var EventWorkflow = class extends WorkflowEntrypoint {
  async run(event, step) {
    const text = await step.do("load event", async () => JSON.stringify(await loadEvent(this.env, event.payload.eventId)));
    const ev = JSON.parse(text);
    if (!ev) return { delivered: [], failed: [] };
    const subs = await step.do("find subscribers", async () => {
      const all = await subscribersOf(this.env, ev.event.type);
      const echo = all.filter((n) => ev.chain.includes(n));
      for (const n of echo) await recordEcho(this.env, n, { type: ev.event.type, eventId: ev.event.eventId, rootId: ev.rootId, chain: ev.chain });
      return all.filter((n) => !ev.chain.includes(n));
    });
    const delivered = [];
    const failed = [];
    for (const name of subs) {
      try {
        await step.do(`deliver to ${name}`, { retries: { limit: 2, delay: 1e3, backoff: "constant" } }, async () => {
          await plugins(this.env, name).deliverEvent(ev);
          return true;
        });
        delivered.push(name);
      } catch {
        failed.push(name);
      }
    }
    return { delivered, failed };
  }
};
async function runCrons(env, at) {
  const out = [];
  for (const p of await installedPlugins(env)) {
    for (const c of p.manifest.crons ?? []) {
      if (!cronMatches(c.schedule, at)) continue;
      try {
        await plugins(env, p.name).runCron(c.name);
        out.push({ plugin: p.name, cron: c.name, ok: true });
      } catch (err) {
        out.push({ plugin: p.name, cron: c.name, ok: false, error: errorMessage(err) });
      }
    }
  }
  return out;
}

// worker/kernel/stubs.ts
import { WorkerEntrypoint } from "cloudflare:workers";

// worker/kernel/call-limit.ts
var CALL_LIMIT_MS = 5 * 6e4;
function callLimitMs(env) {
  if (testMode(env) && env.TEST_CALL_LIMIT_MS) {
    const ms = Number(env.TEST_CALL_LIMIT_MS);
    if (Number.isFinite(ms) && ms > 0) return Math.min(ms, CALL_LIMIT_MS);
  }
  return CALL_LIMIT_MS;
}

// worker/kernel/assets.ts
var ApprovalInputError = class extends Error {
};
var bad2 = (m) => {
  throw new ApprovalInputError(m);
};
var ASSET_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/svg+xml", "application/pdf", "text/plain"];
var ASSET_MAX_BYTES = 1024 * 1024;
async function putAsset(env, input, by) {
  if (typeof input.contentType !== "string" || !ASSET_TYPES.includes(input.contentType)) bad2(`contentType must be one of ${ASSET_TYPES.join(", ")}`);
  if (typeof input.data !== "string" || input.data === "") bad2("data must be the file as base64");
  let bytes;
  try {
    bytes = unb64(input.data);
  } catch {
    return bad2("data is not valid base64");
  }
  if (bytes.length > ASSET_MAX_BYTES) bad2(`a file can be at most ${ASSET_MAX_BYTES} bytes`);
  const db = await database(env);
  const id = crypto.randomUUID();
  await db.prepare("INSERT INTO assets (id, content_type, bytes, size, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(id, input.contentType, bytes, bytes.length, by.userId, (/* @__PURE__ */ new Date()).toISOString()).run();
  return { assetId: id, url: assetUrl2(id), contentType: input.contentType, size: bytes.length };
}
var assetUrl2 = (id) => `/api/assets/${id}`;
async function getAsset(env, id) {
  const db = await database(env);
  const row = await db.prepare("SELECT content_type, bytes FROM assets WHERE id = ?").bind(id).first();
  if (!row) return null;
  const bytes = row.bytes instanceof ArrayBuffer ? row.bytes : new Uint8Array(row.bytes).buffer;
  return { contentType: row.content_type, bytes };
}
var UUID2 = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function str(v, field, min, max) {
  if (typeof v !== "string" || v.length < min || v.length > max) bad2(`${field} must be ${min} to ${max} characters`);
  return v;
}
function only(o, keys2, where) {
  for (const k of Object.keys(o)) if (!keys2.includes(k)) bad2(`${where}: unknown field ${k}`);
}
function shapeItem(item, i) {
  const at = `items[${i}]`;
  if (typeof item !== "object" || item === null || Array.isArray(item)) return bad2(`${at} must be an object`);
  const it = item;
  const label = str(it.label, `${at}.label`, 1, 120);
  switch (it.kind) {
    case "text":
      only(it, ["kind", "label", "text"], at);
      return { kind: "text", label, text: str(it.text, `${at}.text`, 1, 2e4) };
    case "link": {
      only(it, ["kind", "label", "url"], at);
      const url = str(it.url, `${at}.url`, 1, 2e3);
      let u;
      try {
        u = new URL(url);
      } catch {
        return bad2(`${at}.url is not a valid URL`);
      }
      if (u.protocol !== "https:" && u.protocol !== "http:") bad2(`${at}.url must be an http or https URL`);
      return { kind: "link", label, url };
    }
    case "diff":
      only(it, ["kind", "label", "before", "after"], at);
      return { kind: "diff", label, before: str(it.before, `${at}.before`, 0, 1e5), after: str(it.after, `${at}.after`, 0, 1e5) };
    case "asset":
      only(it, ["kind", "label", "assetId"], at);
      if (typeof it.assetId !== "string" || !UUID2.test(it.assetId)) return bad2(`${at}.assetId is not an asset id`);
      return { kind: "asset", label, assetId: it.assetId };
    default:
      return bad2(`${at}.kind must be text, link, diff or asset`);
  }
}
function checkApprovalShape(request) {
  if (typeof request !== "object" || request === null || Array.isArray(request)) return bad2("the request must be an object");
  const r = request;
  only(r, ["title", "items", "approver", "expiresIn"], "request");
  const title = str(r.title, "title", 1, 200);
  if (!Array.isArray(r.items) || r.items.length === 0 || r.items.length > 50) bad2("items must be a list of 1 to 50 items");
  const items = r.items.map((item, i) => shapeItem(item, i));
  let approver = null;
  if (r.approver !== void 0) {
    const a = r.approver;
    if (typeof a !== "object" || a === null || typeof a.userId !== "string") return bad2("approver must be { userId }");
    only(a, ["userId"], "approver");
    approver = a.userId;
  }
  let expiresInMs;
  if (r.expiresIn !== void 0) {
    const ms = parseDuration(r.expiresIn);
    if (ms === null || ms > MAX_WAIT_MS) bad2('expiresIn must look like "7 days" and be at most 365 days');
    expiresInMs = ms;
  }
  return { title, items, approver, expiresInMs };
}
async function checkApprovalRequest(env, request) {
  const shaped = checkApprovalShape(request);
  const items = [];
  for (let i = 0; i < shaped.items.length; i++) {
    const it = shaped.items[i];
    if (it.kind !== "asset") {
      items.push(it);
      continue;
    }
    const db = await database(env);
    const row = await db.prepare("SELECT content_type FROM assets WHERE id = ?").bind(it.assetId).first();
    if (!row) return bad2(`items[${i}].assetId: no such asset`);
    items.push({ kind: "asset", label: it.label, assetId: it.assetId, url: assetUrl2(it.assetId), contentType: row.content_type });
  }
  if (shaped.approver !== null) {
    const user = await getUser(env, shaped.approver);
    if (!user || !user.active) bad2("approver must be an active workspace user");
  }
  return { ...shaped, items };
}

// worker/kernel/stubs.ts
var STUB_CLASSES = {
  CRM: "CrmStub",
  EVENTS: "EventsStub",
  WORKFLOWS: "WorkflowsStub",
  APPROVALS: "ApprovalsStub",
  NOTIFY: "NotifyStub",
  HTTP: "HttpStub",
  PAGES: "PagesStub"
};
function allow(props, binding, method) {
  if (!props.methods.includes(method)) throw new Error(`${binding}.${method} is not granted to plugin ${props.plugin}`);
}
var CALL_LIMIT_MINUTES = CALL_LIMIT_MS / 6e4;
function refusedCallError(state, props, binding, method) {
  return state === "overtime" ? new Error(`${binding}.${method} was refused: this stub belongs to a call of plugin ${props.plugin} that has run longer than the call time limit of ${CALL_LIMIT_MINUTES} minutes. Split long work into shorter calls.`) : new Error(`${binding}.${method} was refused: this stub belongs to a call of plugin ${props.plugin} that has ended. Use ctx.env of the call that is running.`);
}
async function admit(env, props, binding, method) {
  allow(props, binding, method);
  const state = typeof props.call === "string" ? await plugins(env, props.plugin).callState(props.call) : "ended";
  if (state !== "running") {
    await logRefusal(env, props.plugin, binding, method, state);
    throw refusedCallError(state, props, binding, method);
  }
}
var STUB_REFUSED_KIND = "stub.refused";
var REFUSAL_REASON = {
  ended: "it used a stub from a call that had already ended, so nothing was done. The plugin's code kept ctx.env for later or did not await a stub call.",
  overtime: `its call had run longer than the call time limit of ${CALL_LIMIT_MINUTES} minutes, so nothing was done. The plugin's code did too much in one call or waited too long; long work belongs in shorter calls or a workflow.`
};
async function logRefusal(env, plugin, binding, method, state) {
  try {
    const db = await database(env);
    const since = new Date(Date.now() - 6e4).toISOString();
    if (await db.prepare("SELECT 1 FROM plugin_log WHERE plugin = ? AND kind = ? AND at > ? LIMIT 1").bind(plugin, STUB_REFUSED_KIND, since).first()) return;
    await pluginLog(env, plugin, STUB_REFUSED_KIND, `A call to ${binding}.${method} was refused because ${REFUSAL_REASON[state]}`, { binding, method, reason: state });
  } catch (err) {
    console.error(`could not log a refused stub for ${plugin}: ${errorMessage(err)}`);
  }
}
async function spy(env, props, binding, method, args) {
  if (fakeCoreOn(env)) await fakeCore(env).record(props.plugin, binding, method, args);
}
var CrmStub = class extends WorkerEntrypoint {
  // The real business graph in D1 (crm.ts). The source of every write is the
  // plugin name from props, never from the input.
  async getContact(id) {
    await admit(this.env, this.ctx.props, "CRM", "getContact");
    await spy(this.env, this.ctx.props, "CRM", "getContact", [id]);
    return getContact(this.env, id);
  }
  async findContacts(query) {
    await admit(this.env, this.ctx.props, "CRM", "findContacts");
    await spy(this.env, this.ctx.props, "CRM", "findContacts", [query ?? null]);
    return findContacts(this.env, query);
  }
  async upsertContact(input) {
    await admit(this.env, this.ctx.props, "CRM", "upsertContact");
    await spy(this.env, this.ctx.props, "CRM", "upsertContact", [input]);
    return upsertContact(this.env, this.ctx.props.plugin, input, this.ctx.props.cause);
  }
  async getHistory(contactId, options) {
    await admit(this.env, this.ctx.props, "CRM", "getHistory");
    await spy(this.env, this.ctx.props, "CRM", "getHistory", [contactId, options ?? null]);
    return getHistory(this.env, contactId, options);
  }
  async appendHistory(contactId, entry) {
    await admit(this.env, this.ctx.props, "CRM", "appendHistory");
    await spy(this.env, this.ctx.props, "CRM", "appendHistory", [contactId, entry]);
    return appendHistory(this.env, this.ctx.props.plugin, contactId, entry, this.ctx.props.cause);
  }
  async getDeal(id) {
    await admit(this.env, this.ctx.props, "CRM", "getDeal");
    await spy(this.env, this.ctx.props, "CRM", "getDeal", [id]);
    return getDeal(this.env, id);
  }
  async findDeals(query) {
    await admit(this.env, this.ctx.props, "CRM", "findDeals");
    await spy(this.env, this.ctx.props, "CRM", "findDeals", [query ?? null]);
    return findDeals(this.env, query);
  }
  async upsertDeal(input) {
    await admit(this.env, this.ctx.props, "CRM", "upsertDeal");
    await spy(this.env, this.ctx.props, "CRM", "upsertDeal", [input]);
    return (await upsertDeal(this.env, this.ctx.props.plugin, input, this.ctx.props.cause)).deal;
  }
};
var EventsStub = class extends WorkerEntrypoint {
  async emit(type, payload) {
    await admit(this.env, this.ctx.props, "EVENTS", "emit");
    if (!this.ctx.props.emits.includes(type)) throw new Error(`event type ${type} is not listed in events.emits of plugin ${this.ctx.props.plugin}`);
    const schema = this.ctx.props.emitSchemas[type];
    if (schema !== void 0) {
      const errors = validateSchema(schema, payload);
      if (errors.length > 0) throw new Error(`payload does not match the payloadSchema of ${type}: ${errors.map((e) => `${e.path || "/"} ${e.message}`).join("; ")}`);
    }
    await spy(this.env, this.ctx.props, "EVENTS", "emit", [type, payload]);
    const r = await emitEvent(this.env, this.ctx.props.plugin, type, payload, this.ctx.props.plugin, this.ctx.props.cause);
    if (r.cut) throw new Error(r.cut);
    return { eventId: r.eventId };
  }
};
var WorkflowsStub = class extends WorkerEntrypoint {
  // Only workflows the manifest declares; the steps come from the manifest
  // the stub was minted for, never from the plugin's call.
  async start(name, input, options) {
    await admit(this.env, this.ctx.props, "WORKFLOWS", "start");
    await spy(this.env, this.ctx.props, "WORKFLOWS", "start", [name, input, options ?? null]);
    return startRun(this.env, this.ctx.props.plugin, this.ctx.props.workflows, name, input, options, this.ctx.props.cause);
  }
  // Only this plugin's own runs.
  async get(instanceId) {
    await admit(this.env, this.ctx.props, "WORKFLOWS", "get");
    const r = await runStatus(this.env, this.ctx.props.plugin, instanceId);
    if (!r) return null;
    return { instanceId: r.instanceId, workflow: r.workflow, state: r.state, startedAt: r.startedAt };
  }
  async cancel(instanceId) {
    await admit(this.env, this.ctx.props, "WORKFLOWS", "cancel");
    await cancelRun(this.env, this.ctx.props.plugin, instanceId);
  }
};
var ApprovalsStub = class extends WorkerEntrypoint {
  // Checked at creation: item kinds and fields, same-origin assets, and an
  // approver who is an active workspace user (assets.ts).
  async request(request) {
    await admit(this.env, this.ctx.props, "APPROVALS", "request");
    const r = await checkApprovalRequest(this.env, request);
    return approvalQueue(this.env).create({
      plugin: this.ctx.props.plugin,
      scope: "approvals.request",
      title: r.title,
      request: { title: r.title, items: r.items },
      approver: r.approver,
      // Issue #27: the person who ran the action is the requester, so they
      // cannot approve a sign-off their own action asked for.
      requestedBy: this.ctx.props.actor ?? null,
      expiresInMs: r.expiresInMs
    });
  }
  // Only approvals this plugin's own calls created; not the kernel's install
  // and upgrade tickets, and nothing of other plugins.
  async get(approvalId) {
    await admit(this.env, this.ctx.props, "APPROVALS", "get");
    const a = await approvalQueue(this.env).get(approvalId);
    return a && a.plugin === this.ctx.props.plugin && !isKernelScope(a.scope) ? toStatus(a) : null;
  }
  async list(filter) {
    await admit(this.env, this.ctx.props, "APPROVALS", "list");
    const rows = await approvalQueue(this.env).list({ plugin: this.ctx.props.plugin, state: filter?.state, limit: filter?.limit, pluginCreated: true });
    return rows.map(toStatus);
  }
};
var NotifyStub = class extends WorkerEntrypoint {
  // In-app notification to workspace users (default: Owners).
  async team(message) {
    await admit(this.env, this.ctx.props, "NOTIFY", "team");
    await spy(this.env, this.ctx.props, "NOTIFY", "team", [message]);
    await notifyTeam(this.env, this.ctx.props.plugin, message);
  }
  // Gated (notify.contact requires approval): resolve the recipient, queue
  // the exact message and recipient, send nothing.
  async contact(message) {
    await admit(this.env, this.ctx.props, "NOTIFY", "contact");
    const stored = await prepareContactMessage(this.env, message);
    return approvalQueue(this.env).create({
      plugin: this.ctx.props.plugin,
      scope: "notify.contact",
      title: `Send ${stored.message.channel} to contact ${stored.message.contactId}`,
      request: stored,
      // Issue #52: the person who ran the action may follow the ticket, read
      // only. It does not stop anyone from approving.
      runBy: this.ctx.props.actor ?? null
    });
  }
};
var HttpStub = class extends WorkerEntrypoint {
  async get(request) {
    await admit(this.env, this.ctx.props, "HTTP", "get");
    const req = { url: request?.url, method: "GET", headers: request?.headers, credential: request?.credential };
    return gatewayFetch(this.env, this.ctx.props.plugin, this.ctx.props.http, req);
  }
  // Gated (http.write requires approval): check and normalize it, queue
  // exactly the request that will be sent, send nothing.
  async send(request) {
    await admit(this.env, this.ctx.props, "HTTP", "send");
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(request?.method)) throw new Error("method must be POST, PUT, PATCH or DELETE");
    if (typeof request.purpose !== "string" || request.purpose === "") throw new Error("purpose is required");
    const { host: _host, ...prepared } = prepareRequest(this.ctx.props.plugin, this.ctx.props.http, request);
    return approvalQueue(this.env).create({
      plugin: this.ctx.props.plugin,
      scope: "http.write",
      title: `${prepared.method} ${prepared.url}`,
      request: { ...prepared, purpose: request.purpose },
      // Issue #52: read only, as for notify.contact above.
      runBy: this.ctx.props.actor ?? null
    });
  }
};
async function takeDownRefusal(env, actor) {
  const user = actor === null ? null : await getUser(env, actor);
  if (user && user.active && (user.role === "owner" || user.role === "marketer")) return null;
  return { ok: false, problems: [{ code: "role.not-allowed", message: "Only an Owner or a Marketer can take a page down. This action was not run by one.", where: "actor" }] };
}
var PagesStub = class extends WorkerEntrypoint {
  async check(input) {
    await admit(this.env, this.ctx.props, "PAGES", "check");
    await spy(this.env, this.ctx.props, "PAGES", "check", [input]);
    const r = await preparePage(this.env, this.ctx.props.plugin, input);
    if (!r.ok) return { ok: false, problems: r.problems };
    const previewId = await createDraftPreview(this.env, this.ctx.props.plugin, this.ctx.props.actor ?? null, r.page);
    return { ok: true, html: r.page.document, previewId };
  }
  async list() {
    await admit(this.env, this.ctx.props, "PAGES", "list");
    return (await livePages(this.env, { plugin: this.ctx.props.plugin })).map((p) => ({ path: p.path, title: p.title, publishedAt: p.publishedAt }));
  }
  // Issue #109 (owner, 2026-12-09: "Yes (recommended)."): only an Owner or
  // a Marketer may take a page down, as with the kernel's own unpublish,
  // although any workspace user may run a plugin action. An allowlist on the
  // user who ran the action, read now: Staff, a disabled or unknown user, and
  // a call with no actor (an event handler, a workflow step) are refused with
  // the page left live. The log records who ran it.
  async unpublish(path) {
    await admit(this.env, this.ctx.props, "PAGES", "unpublish");
    await spy(this.env, this.ctx.props, "PAGES", "unpublish", [path]);
    const refused2 = await takeDownRefusal(this.env, this.ctx.props.actor ?? null);
    if (refused2) return refused2;
    const user = await getUser(this.env, this.ctx.props.actor);
    const done = await unpublishPage(this.env, path, { plugin: this.ctx.props.plugin, actor: user.id });
    if (!done) throw new Error(`plugin ${this.ctx.props.plugin} has no live page at ${typeof path === "string" ? path : "that path"}`);
  }
  // Gated (pages.publish requires approval): check, queue the exact page,
  // publish nothing.
  async requestPublish(input) {
    await admit(this.env, this.ctx.props, "PAGES", "requestPublish");
    await spy(this.env, this.ctx.props, "PAGES", "requestPublish", [input]);
    const r = await preparePage(this.env, this.ctx.props.plugin, input);
    if (!r.ok) return { ok: false, problems: r.problems };
    try {
      return await approvalQueue(this.env).create({
        plugin: this.ctx.props.plugin,
        scope: PUBLISH_SCOPE,
        title: `Publish ${r.page.path}`,
        request: { page: r.page },
        // As for gated sends (issue #52): the person who ran the action may
        // follow the ticket, and an Owner may approve a page their own action
        // asked for (owner decision 5, docs/public.md section 13).
        runBy: this.ctx.props.actor ?? null,
        maxPending: MAX_PENDING_PUBLISH
      });
    } catch (err) {
      if (!errorMessage(err).includes(PENDING_LIMIT_ERROR)) throw err;
      return {
        ok: false,
        problems: [{ code: "page.too-many-pending", message: `This plugin already has ${MAX_PENDING_PUBLISH} pages waiting for sign-off. Wait until they are decided before asking for another.`, where: "plugin" }]
      };
    }
  }
};

// worker/kernel/preview.ts
import { WorkerEntrypoint as WorkerEntrypoint2 } from "cloudflare:workers";
var PREVIEW_TTL_MS = 60 * 60 * 1e3;
var PREVIEW_PREFIX = "preview:";
var previewName = (id) => `${PREVIEW_PREFIX}${id}`;
var PREVIEW_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
var isPreviewId = (id) => typeof id === "string" && PREVIEW_ID.test(id);
var previewSupervisor = (env, id) => env.PLUGINS.getByName(previewName(id));
var PREVIEW_STUB_CLASSES = {
  CRM: "PreviewCrmStub",
  EVENTS: "PreviewEventsStub",
  WORKFLOWS: "PreviewWorkflowsStub",
  APPROVALS: "PreviewApprovalsStub",
  NOTIFY: "PreviewNotifyStub",
  HTTP: "PreviewHttpStub",
  PAGES: "PreviewPagesStub"
};
var PREVIEW_SKIPPED_LOOKUPS = "In a preview, asset ids and the approver are checked for shape only; they are looked up when the installed plugin makes the request.";
function previewTables(sql) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS _os_pv_contacts (id TEXT PRIMARY KEY, name TEXT, email TEXT UNIQUE, phone TEXT UNIQUE, notes TEXT, tags TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS _os_pv_timeline (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, contact_id TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL, data TEXT, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS _os_pv_deals (id TEXT PRIMARY KEY, contact_id TEXT NOT NULL, title TEXT NOT NULL, stage TEXT NOT NULL, amount INTEGER, currency TEXT, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS _os_pv_effects (seq INTEGER PRIMARY KEY AUTOINCREMENT, binding TEXT NOT NULL, method TEXT NOT NULL, args TEXT NOT NULL, result TEXT NOT NULL, at TEXT NOT NULL);
  `);
}
var wrap2 = (text) => text === null ? null : { kind: "untrusted_text", text, source: "plugin" };
var contact = (r) => ({ id: r.id, name: wrap2(r.name), email: r.email, phone: r.phone, notes: wrap2(r.notes), tags: JSON.parse(r.tags), createdAt: r.created_at, updatedAt: r.updated_at });
var history = (r) => ({
  id: r.id,
  contactId: r.contact_id,
  source: r.source,
  kind: r.kind,
  summary: { kind: "untrusted_text", text: r.summary, source: "plugin" },
  data: r.data === null ? null : { kind: "untrusted_data", value: JSON.parse(r.data), source: "plugin" },
  at: r.at
});
var deal = (r) => ({ id: r.id, contactId: r.contact_id, title: wrap2(r.title), stage: r.stage, amount: r.amount, currency: r.currency, updatedAt: r.updated_at });
var obj = (v, what) => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`${what} must be an object`);
  return v;
};
var limitOf = (v) => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 100 ? v : 50;
var previewTicket = () => ({ status: "pending_approval", approvalId: `preview-${crypto.randomUUID()}` });
function previewOp(sql, plugin, binding, method, args) {
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const result = run();
  sql.exec("INSERT INTO _os_pv_effects (binding, method, args, result, at) VALUES (?, ?, ?, ?, ?)", binding, method, JSON.stringify(args ?? []), JSON.stringify(result ?? null), now);
  return result;
  function run() {
    const key = `${binding}.${method}`;
    switch (key) {
      case "CRM.getContact": {
        const r = sql.exec("SELECT * FROM _os_pv_contacts WHERE id = ?", String(args[0])).toArray()[0];
        return r ? contact(r) : null;
      }
      case "CRM.findContacts": {
        const q = obj(args[0] ?? {}, "query");
        const rows = sql.exec("SELECT * FROM _os_pv_contacts ORDER BY updated_at DESC").toArray();
        const email = q.email !== void 0 ? normalizeEmail(q.email) : void 0;
        const phone = q.phone !== void 0 ? normalizePhone(q.phone) : void 0;
        const text = typeof q.text === "string" ? q.text.toLowerCase() : void 0;
        return rows.filter((r) => (email === void 0 || r.email === email) && (phone === void 0 || r.phone === phone) && (text === void 0 || `${r.name ?? ""} ${r.email ?? ""}`.toLowerCase().includes(text))).slice(0, limitOf(q.limit)).map(contact);
      }
      case "CRM.upsertContact": {
        const input = obj(args[0], "input");
        const email = input.email !== void 0 && input.email !== "" ? normalizeEmail(input.email) : null;
        if (input.email !== void 0 && input.email !== "" && !email) throw new Error("email is not a valid address");
        const phone = input.phone !== void 0 ? normalizePhone(input.phone) : null;
        if (input.phone !== void 0 && !phone) throw new Error("phone must be 7 to 15 digits");
        if (!email && !phone) throw new Error("a contact needs an email or a phone");
        const found = (email ? sql.exec("SELECT * FROM _os_pv_contacts WHERE email = ?", email).toArray()[0] : void 0) ?? (phone ? sql.exec("SELECT * FROM _os_pv_contacts WHERE phone = ?", phone).toArray()[0] : void 0);
        const tags = [.../* @__PURE__ */ new Set([...found ? JSON.parse(found.tags) : [], ...input.tags ?? []])];
        if (found) {
          sql.exec(
            "UPDATE _os_pv_contacts SET name = ?, email = ?, phone = ?, notes = ?, tags = ?, updated_at = ? WHERE id = ?",
            input.name ?? found.name,
            email ?? found.email,
            phone ?? found.phone,
            input.notes ?? found.notes,
            JSON.stringify(tags),
            now,
            found.id
          );
          return { contact: contact(sql.exec("SELECT * FROM _os_pv_contacts WHERE id = ?", found.id).one()), created: false };
        }
        const id = crypto.randomUUID();
        sql.exec("INSERT INTO _os_pv_contacts VALUES (?, ?, ?, ?, ?, ?, ?, ?)", id, input.name ?? null, email, phone, input.notes ?? null, JSON.stringify(tags), now, now);
        return { contact: contact(sql.exec("SELECT * FROM _os_pv_contacts WHERE id = ?", id).one()), created: true };
      }
      case "CRM.appendHistory": {
        const contactId = String(args[0]);
        const entry = obj(args[1], "entry");
        if (sql.exec("SELECT 1 FROM _os_pv_contacts WHERE id = ?", contactId).toArray().length === 0) throw new Error(`contact ${contactId} does not exist`);
        if (typeof entry.kind !== "string" || typeof entry.summary !== "string" || entry.summary === "") throw new Error("an entry needs kind and summary");
        const id = crypto.randomUUID();
        sql.exec("INSERT INTO _os_pv_timeline (id, contact_id, source, kind, summary, data, at) VALUES (?, ?, ?, ?, ?, ?, ?)", id, contactId, plugin, entry.kind, entry.summary, entry.data === void 0 ? null : JSON.stringify(entry.data), entry.at ?? now);
        return history(sql.exec("SELECT * FROM _os_pv_timeline WHERE id = ?", id).one());
      }
      case "CRM.getHistory": {
        const o = args[1] ?? {};
        return sql.exec("SELECT * FROM _os_pv_timeline WHERE contact_id = ? ORDER BY at DESC, seq DESC LIMIT ?", String(args[0]), limitOf(o.limit)).toArray().map(history);
      }
      case "CRM.getDeal": {
        const r = sql.exec("SELECT * FROM _os_pv_deals WHERE id = ?", String(args[0])).toArray()[0];
        return r ? deal(r) : null;
      }
      case "CRM.findDeals": {
        const q = obj(args[0] ?? {}, "query");
        return sql.exec("SELECT * FROM _os_pv_deals ORDER BY updated_at DESC").toArray().filter((r) => (q.contactId === void 0 || r.contact_id === q.contactId) && (q.stage === void 0 || r.stage === q.stage)).slice(0, limitOf(q.limit)).map(deal);
      }
      case "CRM.upsertDeal": {
        const input = obj(args[0], "input");
        if (sql.exec("SELECT 1 FROM _os_pv_contacts WHERE id = ?", String(input.contactId)).toArray().length === 0) throw new Error(`contact ${input.contactId} does not exist`);
        const id = input.id ?? crypto.randomUUID();
        sql.exec("INSERT OR REPLACE INTO _os_pv_deals VALUES (?, ?, ?, ?, ?, ?, ?)", id, input.contactId, String(input.title), String(input.stage), input.amount ?? null, input.currency ?? null, now);
        return deal(sql.exec("SELECT * FROM _os_pv_deals WHERE id = ?", id).one());
      }
      case "EVENTS.emit":
        return { eventId: `preview-${crypto.randomUUID()}` };
      case "WORKFLOWS.start":
        return { instanceId: `preview-${crypto.randomUUID()}` };
      case "WORKFLOWS.get":
        return null;
      case "WORKFLOWS.cancel":
        return null;
      case "APPROVALS.request":
      case "NOTIFY.contact":
      case "HTTP.send":
        return previewTicket();
      case "APPROVALS.get":
        return null;
      case "APPROVALS.list":
        return [];
      case "NOTIFY.team":
        return null;
      // PAGES (issue #76): the stub ran the pure checks and passes their
      // outcome in; nothing here reads or writes a page.
      case "PAGES.check":
        return obj(args[0], "call").result;
      case "PAGES.requestPublish": {
        const refused2 = obj(args[0], "call").refused;
        return refused2 ?? previewTicket();
      }
      case "PAGES.list":
        return [];
      case "PAGES.unpublish":
        return obj(args[0], "call").refused ?? null;
      default:
        throw new Error(`${key} is not available in a preview`);
    }
  }
}
function previewEffects(sql, afterSeq = 0) {
  return sql.exec("SELECT * FROM _os_pv_effects WHERE seq > ? ORDER BY seq LIMIT 200", afterSeq).toArray().map((r) => ({ seq: r.seq, binding: r.binding, method: r.method, args: JSON.parse(r.args), result: JSON.parse(r.result), at: r.at }));
}
var PreviewStub = class extends WorkerEntrypoint2 {
  op(binding, method, args) {
    allow(this.ctx.props, binding, method);
    return this.env.PLUGINS.getByName(this.ctx.props.preview).previewCall(binding, method, args, this.ctx.props.call);
  }
};
var PreviewCrmStub = class extends PreviewStub {
  getContact(id) {
    return this.op("CRM", "getContact", [id]);
  }
  findContacts(query) {
    return this.op("CRM", "findContacts", [query ?? {}]);
  }
  upsertContact(input) {
    return this.op("CRM", "upsertContact", [input]);
  }
  getHistory(contactId, options) {
    return this.op("CRM", "getHistory", [contactId, options ?? {}]);
  }
  appendHistory(contactId, entry) {
    return this.op("CRM", "appendHistory", [contactId, entry]);
  }
  getDeal(id) {
    return this.op("CRM", "getDeal", [id]);
  }
  findDeals(query) {
    return this.op("CRM", "findDeals", [query ?? {}]);
  }
  upsertDeal(input) {
    return this.op("CRM", "upsertDeal", [input]);
  }
};
var PreviewEventsStub = class extends PreviewStub {
  // The same checks as EventsStub.emit; the event is recorded, not stored or
  // delivered.
  emit(type, payload) {
    allow(this.ctx.props, "EVENTS", "emit");
    if (!this.ctx.props.emits.includes(type)) throw new Error(`event type ${type} is not listed in events.emits of plugin ${this.ctx.props.plugin}`);
    const schema = this.ctx.props.emitSchemas[type];
    if (schema !== void 0) {
      const errors = validateSchema(schema, payload);
      if (errors.length > 0) throw new Error(`payload does not match the payloadSchema of ${type}: ${errors.map((e) => `${e.path || "/"} ${e.message}`).join("; ")}`);
    }
    return this.op("EVENTS", "emit", [type, payload]);
  }
};
var PreviewWorkflowsStub = class extends PreviewStub {
  // Recorded, never started.
  start(name, input, options) {
    allow(this.ctx.props, "WORKFLOWS", "start");
    if (!this.ctx.props.workflows.some((w) => w.name === name)) throw new Error(`workflow ${name} is not declared in the manifest of plugin ${this.ctx.props.plugin}`);
    return this.op("WORKFLOWS", "start", [name, input, options ?? null]);
  }
  get(instanceId) {
    return this.op("WORKFLOWS", "get", [instanceId]);
  }
  cancel(instanceId) {
    return this.op("WORKFLOWS", "cancel", [instanceId]);
  }
};
var PreviewApprovalsStub = class extends PreviewStub {
  // The request's shape is checked as a real one would be, then recorded. No
  // ticket is created. Asset ids and the approver are not looked up: a
  // preview reads nothing from the real assets or users tables (issue #27),
  // so the recorded effect says the lookups were skipped.
  request(request) {
    allow(this.ctx.props, "APPROVALS", "request");
    const r = checkApprovalShape(request);
    return this.op("APPROVALS", "request", [{ title: r.title, items: r.items, approver: r.approver, notChecked: PREVIEW_SKIPPED_LOOKUPS }]);
  }
  get(approvalId) {
    return this.op("APPROVALS", "get", [approvalId]);
  }
  list(filter) {
    return this.op("APPROVALS", "list", [filter ?? null]);
  }
};
var PreviewNotifyStub = class extends PreviewStub {
  team(message) {
    return this.op("NOTIFY", "team", [message]);
  }
  // Recorded with the exact message; nothing is queued or sent.
  contact(message) {
    return this.op("NOTIFY", "contact", [message]);
  }
};
var PreviewHttpStub = class extends PreviewStub {
  // No network in a preview, not even reads.
  get(_request) {
    allow(this.ctx.props, "HTTP", "get");
    return Promise.reject(new Error("HTTP.get is not available in a preview: nothing leaves the preview"));
  }
  // Checked like a real send (host allowlist, credential names), recorded,
  // never sent.
  send(request) {
    allow(this.ctx.props, "HTTP", "send");
    const { host: _host, ...prepared } = prepareRequest(this.ctx.props.plugin, this.ctx.props.http, request);
    return this.op("HTTP", "send", [{ ...prepared, purpose: request?.purpose }]);
  }
};
var PREVIEW_PAGES_NOT_CHECKED = "In a preview, only the page itself is checked. Declared forms, images, the business identity, thanksPath and who holds the path are checked when the installed plugin makes the call.";
var PREVIEW_UNPUBLISH_NOT_CHECKED = "In a preview, only the role of the person who ran the action is checked (Owner or Marketer). Whether a page is live at the path is checked when the installed plugin makes the call.";
var PreviewPagesStub = class extends PreviewStub {
  async check(input) {
    allow(this.ctx.props, "PAGES", "check");
    const r = await checkPageInput(this.env, input);
    const result = r.ok ? { ok: true, html: r.page.document, previewId: `preview-${crypto.randomUUID()}` } : { ok: false, problems: r.problems };
    return this.op("PAGES", "check", [{ input, notChecked: PREVIEW_PAGES_NOT_CHECKED, result }]);
  }
  list() {
    return this.op("PAGES", "list", []);
  }
  // The role rule is the real one (issue #119): the user who ran the action
  // is read from the real users table. Whether a page is live at the path is
  // not looked up.
  async unpublish(path) {
    allow(this.ctx.props, "PAGES", "unpublish");
    const refused2 = await takeDownRefusal(this.env, this.ctx.props.actor ?? null);
    return this.op("PAGES", "unpublish", [{ path, notChecked: PREVIEW_UNPUBLISH_NOT_CHECKED, ...refused2 ? { refused: refused2 } : {} }]);
  }
  async requestPublish(input) {
    allow(this.ctx.props, "PAGES", "requestPublish");
    const r = await checkPageInput(this.env, input);
    return this.op("PAGES", "requestPublish", [{ input, notChecked: PREVIEW_PAGES_NOT_CHECKED, ...r.ok ? {} : { refused: { ok: false, problems: r.problems } } }]);
  }
};

// worker/kernel/preview-cap.ts
var PREVIEW_CAP = 3;
var PREVIEW_LOADS_PER_HOUR = 10;
var HOUR_MS = 60 * 60 * 1e3;
async function reservePreview(env, previewId, userId, ttlMs) {
  const db = await database(env);
  const now = /* @__PURE__ */ new Date();
  const nowIso = now.toISOString();
  const hourAgo = new Date(now.getTime() - HOUR_MS).toISOString();
  const [, , insert] = await db.batch([
    db.prepare("DELETE FROM previews WHERE expires_at <= ?").bind(nowIso),
    db.prepare("DELETE FROM preview_loads WHERE created_at <= ?").bind(hourAgo),
    db.prepare(
      "INSERT INTO previews (id, created_by, created_at, expires_at) SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM previews WHERE created_by = ? AND expires_at > ?) < ? AND (SELECT COUNT(*) FROM preview_loads WHERE created_by = ? AND created_at > ?) < ?"
    ).bind(previewId, userId, nowIso, new Date(now.getTime() + ttlMs).toISOString(), userId, nowIso, PREVIEW_CAP, userId, hourAgo, PREVIEW_LOADS_PER_HOUR),
    // Counted only when the preview above was recorded.
    db.prepare("INSERT INTO preview_loads (id, created_by, created_at) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM previews WHERE id = ?)").bind(previewId, userId, nowIso, previewId)
  ]);
  if (insert.meta.changes === 1) return { ok: true };
  const live = await livePreviews(env, userId);
  const loads = await db.prepare("SELECT created_at FROM preview_loads WHERE created_by = ? AND created_at > ? ORDER BY created_at").bind(userId, hourAgo).all();
  if (loads.results.length >= PREVIEW_LOADS_PER_HOUR) {
    const oldest = loads.results[loads.results.length - PREVIEW_LOADS_PER_HOUR].created_at;
    return { ok: false, reason: "hourly", live, nextFreeAt: new Date(Date.parse(oldest) + HOUR_MS).toISOString() };
  }
  return { ok: false, reason: "live", live };
}
async function livePreviews(env, userId) {
  const db = await database(env);
  const rows = await db.prepare("SELECT id, expires_at FROM previews WHERE created_by = ? AND expires_at > ? ORDER BY expires_at").bind(userId, (/* @__PURE__ */ new Date()).toISOString()).all();
  return rows.results.map((r) => ({ previewId: r.id, expiresAt: r.expires_at }));
}
async function releasePreview(env, previewId) {
  const db = await database(env);
  await db.prepare("DELETE FROM previews WHERE id = ?").bind(previewId).run();
}

export {
  __commonJS,
  __export,
  __toESM,
  database,
  schemaRefusal,
  manifest_schema_default,
  ui_schema_default,
  validateSchema,
  CONTRACT_VERSION,
  SCOPES,
  CORE_EVENTS,
  RESERVED_NAMES,
  effectiveScopes,
  bindingsFor,
  validateBundle,
  pagePathProblem,
  migrationFiles,
  validateUpgrade,
  embeddedKernelEnv,
  plugins,
  sha256,
  errorMessage,
  randomToken,
  normalizeEmail,
  getUser,
  listUsers,
  setupOwner,
  inviteUser,
  acceptInvite,
  reissueInvite,
  checkLogin,
  disableUser,
  enableUser,
  purgeExpired,
  createSession,
  sessionUser,
  endSession,
  sessionCookie,
  clearedCookie,
  cookieToken,
  listNotifications,
  markRead,
  register,
  installedPlugins,
  registryEntry,
  LOG_ATTENTION_KINDS,
  isLogCursor,
  readPluginLog,
  prunePluginLog,
  causeForHandler,
  CrmInputError,
  getContact,
  findContacts,
  getHistory,
  findDeals,
  VaultInputError,
  checkSecret,
  putSecret,
  deleteSecret,
  listSecrets,
  shellLookups,
  ASSET_PATH,
  acceptedOrigin,
  serveForms,
  purgeFormCounters,
  handleFormPost,
  PUBLISH_SCOPE,
  PUBLIC_IMAGE_TYPES,
  PageInputError,
  getBusinessIdentity,
  setBusinessIdentity,
  livePage,
  livePages,
  unpublishPage,
  draftPreview,
  listDraftPreviews,
  UUID,
  verifyImageLink,
  previewResponse,
  affectedPages,
  ApprovalQueue,
  approvalQueue,
  mayDecide,
  CORE_REQUESTER,
  requestedBy,
  ranBy,
  mayRead,
  decidableApprovals,
  requestedApprovals,
  readableApprovals,
  toShell,
  decideApproval,
  ApprovalInputError,
  putAsset,
  getAsset,
  checkApprovalRequest,
  TicketWorkflow,
  PluginWorkflow,
  EventWorkflow,
  runCrons,
  CALL_LIMIT_MS,
  callLimitMs,
  STUB_CLASSES,
  refusedCallError,
  CrmStub,
  EventsStub,
  WorkflowsStub,
  ApprovalsStub,
  NotifyStub,
  HttpStub,
  PagesStub,
  PREVIEW_TTL_MS,
  previewName,
  isPreviewId,
  previewSupervisor,
  PREVIEW_STUB_CLASSES,
  previewTables,
  previewOp,
  previewEffects,
  PreviewCrmStub,
  PreviewEventsStub,
  PreviewWorkflowsStub,
  PreviewApprovalsStub,
  PreviewNotifyStub,
  PreviewHttpStub,
  PreviewPagesStub,
  PREVIEW_CAP,
  PREVIEW_LOADS_PER_HOUR,
  reservePreview,
  releasePreview
};
