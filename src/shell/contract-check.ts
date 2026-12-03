// The shell and the kernel each embed the digest of the contract/v0 they were
// built from (contract/digest.ts, scripts/gen-contract-digest.ts). The shell
// takes consent text and the approval rules from its own copy of the
// contract, so a shell left over from an older deploy could show an
// approver the wrong consent text. When the kernel's digest differs, or the
// kernel sent none, Approve is not offered (docs/deploy.md section 1).
import { CONTRACT_DIGEST } from "../../contract/digest.ts";

export const SHELL_CONTRACT: string = CONTRACT_DIGEST;

const short = (d: string) => d.slice(0, 12);

// Why Approve cannot be offered because of the contract, or null when the
// kernel runs the same contract as this page.
export function contractMismatch(kernel: string | null, shell: string = SHELL_CONTRACT): string | null {
  if (kernel === shell) return null;
  if (kernel === null || kernel === "") {
    return "The server did not say which version of the plugin contract it runs, so this page cannot tell whether its consent text and approval rules match the server's. Reload the page; if this stays, redeploy with npm run deploy.";
  }
  return `This page was built for a different version of the plugin contract (${short(shell)}) than the server runs (${short(kernel)}), so its consent text and approval rules may be wrong. Reload the page; if this stays, the shell was not rebuilt for this deploy: redeploy with npm run deploy.`;
}
