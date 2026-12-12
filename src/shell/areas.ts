// The business areas of the menu (issue #210): Marketing, Sales, Ads,
// Analytics, SEO and GEO. Each holds the kernel's own screens that belong to
// it and the screens that do not exist yet. A screen that does not exist yet
// opens a page of fixed text (soon-view.ts) that says what will live there
// and that it arrives as a plugin. Nothing here asks the kernel for anything.
import type { Role } from "./client.ts";

export type AreaId = "marketing" | "sales" | "ads" | "analytics" | "seo";

export type AreaItem = {
  // The last part of the route, `#/<area>/<id>` for a screen that does not
  // exist yet.
  readonly id: string;
  readonly label: string;
  readonly href: string;
  // Who sees the link. Left out: everyone.
  readonly roles?: readonly Role[];
  // Set for a screen that does not exist yet: one sentence, then what will
  // live there.
  readonly soon?: { readonly lead: string; readonly points: readonly string[] };
};

export type Area = {
  readonly id: AreaId;
  readonly label: string;
  readonly icon: string;
  // The ui.json group whose plugin pages are listed inside this area.
  readonly group?: "marketing" | "sales" | "analytics";
  readonly items: readonly AreaItem[];
};

const soon = (area: AreaId, id: string, label: string, lead: string, points: readonly string[]): AreaItem => ({ id, label, href: `#/${area}/${id}`, soon: { lead, points } });
const SENDERS: readonly Role[] = ["owner", "marketer"];

export const AREAS: readonly Area[] = [
  {
    id: "marketing",
    label: "Marketing",
    icon: "mega",
    group: "marketing",
    items: [
      { id: "campaigns", label: "Campaigns", href: "#/campaigns", roles: SENDERS },
      { id: "automations", label: "Automations", href: "#/automations", roles: SENDERS },
      { id: "segments", label: "Segments", href: "#/segments" },
      { id: "templates", label: "Templates", href: "#/store/template" },
      { id: "forms", label: "Forms", href: "#/store/form" },
      { id: "library", label: "Library", href: "#/store" },
      { id: "pages", label: "Pages", href: "#/pages" },
    ],
  },
  {
    id: "sales",
    label: "Sales",
    icon: "case",
    group: "sales",
    items: [
      soon("sales", "pipeline", "Pipeline", "Your open deals as columns you drag between stages, from first enquiry to paid.", ["Stages you name yourself", "A card per deal with its contact and value", "Moves written to each contact's history"]),
      soon("sales", "deals", "Deals", "Every deal and order as a list you can sort and search.", ["Value, stage and owner per deal", "Won and lost totals by month", "Linked to the contact and the campaign that brought it"]),
      { id: "contacts", label: "Contacts", href: "#/contacts" },
    ],
  },
  {
    id: "ads",
    label: "Ads",
    icon: "target",
    items: [
      soon("ads", "campaigns", "Ad campaigns", "Draft and follow ad campaigns on Meta and Google. Nothing spends until you sign it off.", ["Each campaign waits in Approvals with its budget and its exact ads", "Pause and resume", "Results per campaign"]),
      soon("ads", "audiences", "Audiences", "Audiences built from your segments, with consent respected.", ["Only contacts who agreed to advertising use", "The size shown before anything is sent to an ad platform", "Kept in step with the segment"]),
      soon("ads", "creatives", "Creatives", "The images, videos and texts your ads use.", ["People upload the files; plugins refer to them", "Every creative is shown in full on its sign-off card", "Which ads use which creative"]),
      soon("ads", "spend", "Spend", "What was spent, where, against the budgets you approved.", ["Daily spend per platform", "A cap per campaign that only an Owner can raise", "A notice when a cap is near"]),
    ],
  },
  {
    id: "analytics",
    label: "Analytics",
    icon: "bars",
    group: "analytics",
    items: [
      soon("analytics", "overview", "Overview", "One page of the numbers that matter this week.", ["Visits, enquiries, bookings and sales", "This week against last week", "Where each number comes from"]),
      soon("analytics", "attribution", "Attribution", "Which campaign, page or ad a booking or sale came from.", ["UTM tags tied to contacts and deals", "First and last touch", "Kept exact and long-lived, not sampled"]),
      soon("analytics", "traffic", "Traffic", "Visits to your public pages, without cookies.", ["Pages, sources and devices", "Form starts and completions", "Three months of history"]),
      soon("analytics", "reports", "Reports", "Reports you save and get by email.", ["Pick the numbers and the period", "A weekly or monthly send, signed off once", "Download as a file"]),
    ],
  },
  {
    id: "seo",
    label: "SEO and GEO",
    icon: "search",
    items: [
      soon("seo", "pages", "Pages and keywords", "How your pages do in search, and the words people use to find you.", ["Positions for the searches you care about", "Titles and descriptions to fix", "Suggested page changes that wait for your sign-off"]),
      soon("seo", "ai-visibility", "AI visibility", "Whether AI assistants mention your business, and what they say. This is the GEO part: being found in AI answers.", ["Questions customers ask assistants, checked on a schedule", "Where you are named, and where a competitor is", "Facts about you that are wrong or missing"]),
      soon("seo", "listings", "Listings", "Your business listings (maps, directories) in one place.", ["Name, address, phone and hours checked for differences", "Changes to a listing wait for sign-off", "Photos and services per listing"]),
      soon("seo", "reviews", "Reviews", "Reviews from every site, with replies you approve.", ["New reviews as they arrive", "Drafted replies that wait in Approvals", "A request for a review after a visit, only with consent"]),
      soon("seo", "technical", "Technical", "Checks that keep your site readable by search engines and AI crawlers.", ["Broken links and slow pages", "Structured data about your business", "What crawlers may and may not read"]),
    ],
  },
];

// The screen that does not exist yet at `#/<area>/<id>`, or null.
export function soonScreen(area: string, id: string): { area: Area; item: AreaItem } | null {
  const a = AREAS.find((x) => x.id === area);
  const item = a?.items.find((i) => i.soon && i.id === id);
  return a && item ? { area: a, item } : null;
}

// The area a kernel route belongs to, by the hash of its menu link.
export function areaOfHref(href: string): Area | null {
  return AREAS.find((a) => a.items.some((i) => i.href === href)) ?? null;
}

export function visibleItems(area: Area, role: Role): readonly AreaItem[] {
  return area.items.filter((i) => !i.roles || i.roles.includes(role));
}
