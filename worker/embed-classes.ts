// The kernel's classes for embedded mode (issue #131, docs/embed.md sections
// 4.3 and 4.4). The site's Worker entry re-exports them:
//
//   export * from "opensignoff/worker/classes";
//
// The runtime hands every Durable Object, Workflow and WorkerEntrypoint the
// site's env, where the kernel's names carry the OS_ prefix. Each class here
// is the kernel's own class with one change: its constructor maps that env
// (env.ts embeddedKernelEnv) before kernel code sees it, so `this.env.DB` is
// the site's OS_DB and never the site's own DB.
//
// The export names are the kernel's class names, unchanged: wrangler config
// names them, and the supervisor finds the stub classes by name through
// ctx.exports (stubs.ts STUB_CLASSES, preview.ts PREVIEW_STUB_CLASSES).
//
// The standalone Worker (worker/index.ts) exports the base classes and does
// not use this file. No test-only class (FakeCore, the spike classes) is here.
import { embeddedKernelEnv } from "./kernel/env.ts";
import { ApprovalQueue as BaseApprovalQueue } from "./kernel/approvals.ts";
import {
  PreviewActivityStub as BasePreviewActivityStub,
  PreviewApprovalsStub as BasePreviewApprovalsStub,
  PreviewCrmStub as BasePreviewCrmStub,
  PreviewEventsStub as BasePreviewEventsStub,
  PreviewHttpStub as BasePreviewHttpStub,
  PreviewGateStub as BasePreviewGateStub,
  PreviewMediaStub as BasePreviewMediaStub,
  PreviewStoreStub as BasePreviewStoreStub,
  PreviewWorkflowsStub as BasePreviewWorkflowsStub,
} from "./kernel/preview.ts";
import {
  ActivityStub as BaseActivityStub,
  ApprovalsStub as BaseApprovalsStub,
  CrmStub as BaseCrmStub,
  EventsStub as BaseEventsStub,
  HttpStub as BaseHttpStub,
  GateStub as BaseGateStub,
  MediaStub as BaseMediaStub,
  StoreStub as BaseStoreStub,
  WorkflowsStub as BaseWorkflowsStub,
} from "./kernel/stubs.ts";
import { PluginSupervisor as BasePluginSupervisor } from "./kernel/supervisor.ts";
import { EventWorkflow as BaseEventWorkflow, PluginWorkflow as BasePluginWorkflow, TicketWorkflow as BaseTicketWorkflow } from "./kernel/workflows.ts";

// Durable Objects
type DoCtx = ConstructorParameters<typeof BasePluginSupervisor>[0];
export class PluginSupervisor extends BasePluginSupervisor {
  constructor(ctx: DoCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}
export class ApprovalQueue extends BaseApprovalQueue {
  constructor(ctx: DoCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}

// Workflows
type WfCtx = ConstructorParameters<typeof BaseTicketWorkflow>[0];
export class TicketWorkflow extends BaseTicketWorkflow {
  constructor(ctx: WfCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}
export class PluginWorkflow extends BasePluginWorkflow {
  constructor(ctx: WfCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}
export class EventWorkflow extends BaseEventWorkflow {
  constructor(ctx: WfCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}

// The stubs a plugin holds (reached through ctx.exports by name)
type StubCtx = ConstructorParameters<typeof BaseCrmStub>[0];
export class CrmStub extends BaseCrmStub {
  constructor(ctx: StubCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}
export class EventsStub extends BaseEventsStub {
  constructor(ctx: StubCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}
export class WorkflowsStub extends BaseWorkflowsStub {
  constructor(ctx: StubCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}
export class ApprovalsStub extends BaseApprovalsStub {
  constructor(ctx: StubCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}
export class GateStub extends BaseGateStub {
  constructor(ctx: StubCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}
export class HttpStub extends BaseHttpStub {
  constructor(ctx: StubCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}
export class StoreStub extends BaseStoreStub {
  constructor(ctx: StubCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}
export class ActivityStub extends BaseActivityStub {
  constructor(ctx: StubCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}
export class MediaStub extends BaseMediaStub {
  constructor(ctx: StubCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}

// The stubs a plugin preview holds
type PreviewCtx = ConstructorParameters<typeof BasePreviewCrmStub>[0];
export class PreviewCrmStub extends BasePreviewCrmStub {
  constructor(ctx: PreviewCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}
export class PreviewEventsStub extends BasePreviewEventsStub {
  constructor(ctx: PreviewCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}
export class PreviewWorkflowsStub extends BasePreviewWorkflowsStub {
  constructor(ctx: PreviewCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}
export class PreviewApprovalsStub extends BasePreviewApprovalsStub {
  constructor(ctx: PreviewCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}
export class PreviewGateStub extends BasePreviewGateStub {
  constructor(ctx: PreviewCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}
export class PreviewHttpStub extends BasePreviewHttpStub {
  constructor(ctx: PreviewCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}
export class PreviewStoreStub extends BasePreviewStoreStub {
  constructor(ctx: PreviewCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}
export class PreviewActivityStub extends BasePreviewActivityStub {
  constructor(ctx: PreviewCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}
export class PreviewMediaStub extends BasePreviewMediaStub {
  constructor(ctx: PreviewCtx, env: object) {
    super(ctx, embeddedKernelEnv(env));
  }
}
