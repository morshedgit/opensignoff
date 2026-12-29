// The review that comes with a plugin an AI client asks to install or update
// (docs/playbooks/review-a-plugin.md). The core asks that one was done for
// exactly these files (their hash) and shows it on the approval. It never
// judges what the review says: a concern left open is for the person to read.
export type ReviewConcern = { principle: number; guideline?: number; concern: string; reason: string };
export type PluginReview = { bundleHash: string; reviewer: string; sawPictures: boolean; summary: string; concerns: ReviewConcern[] };

const text = (max: number) => ({ type: "string", minLength: 1, maxLength: max });
export const reviewSchema = {
  type: "object",
  description: "The review of exactly these files, by an agent that did not build them (get_playbook review-a-plugin). bundleHash is the one validate_plugin gives. concerns are those left open, each with the builder's reason.",
  required: ["bundleHash", "reviewer", "sawPictures", "summary", "concerns"],
  additionalProperties: false,
  properties: {
    bundleHash: text(100),
    reviewer: { ...text(120), description: "Who reviewed it, such as: a second agent, or: the builder itself, in a second pass." },
    sawPictures: { type: "boolean", description: "Whether the reviewer looked at pictures of the screens." },
    summary: text(400),
    concerns: {
      type: "array",
      maxItems: 20,
      items: {
        type: "object",
        required: ["principle", "concern", "reason"],
        additionalProperties: false,
        properties: { principle: { type: "integer", minimum: 1, maximum: 10 }, guideline: { type: "integer", minimum: 1, maximum: 18, description: "For a design: the guideline of change-the-design it breaks." }, concern: text(400), reason: text(400) },
      },
    },
  },
};

// Why a request without a fitting review is refused, or null.
export function reviewProblem(review: PluginReview | undefined, hash: string): string | null {
  if (!review) return "Have the plugin reviewed first, then send the review with it: get_playbook review-a-plugin says how.";
  if (review.bundleHash !== hash) return `The review is of other files: these have bundleHash ${hash} (validate_plugin). Review them again after any change.`;
  return null;
}
