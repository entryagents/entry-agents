/**
 * Stage A source inventory; deliberately not a runtime UI module.
 * Run from any directory. No browser, database, environment secrets or network.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const WEB_ROOT = fileURLToPath(new URL("../", import.meta.url));
const REGISTRY = fileURLToPath(
  new URL("../../../docs/ui-coverage-registry.json", import.meta.url),
);
const ROUTE_BOUNDARY =
  /\/(page|layout|loading|error|not-found)\.(?:tsx?|jsx?|mdx)$/;
const PAGE_FILE = /\/page\.(?:tsx?|jsx?|mdx)$/;
const SOURCE = /\.tsx$/;
const TEST_SOURCE = /\.(?:test|spec|stories)\.tsx$/;

const BASE_STATES = [
  "data.loading",
  "data.ready",
  "data.empty",
  "data.stale",
  "data.error",
  "data.offline",
] as const;
const ACCESS_STATES = ["access.allowed", "access.denied", "access.unknown"];
const RUN_STATES = [
  "run.idle",
  "run.pending",
  "run.running",
  "run.cancelling",
  "run.terminal",
];
const WORKSPACE_STATES = [
  "workspace.live",
  "workspace.pausing",
  "workspace.archived",
  "workspace.restoring",
  "workspace.failed",
];
const PERMISSION_STATES = [
  "permission.awaiting",
  "permission.approved",
  "permission.rejected",
];
const CHECKOUT_STATES = [
  "checkout.idle",
  "checkout.confirm",
  "checkout.redirect",
  "checkout.pending",
  "checkout.confirmed",
  "checkout.failed",
];

// Required presentation scenarios, not new server/DB statuses; applicability
// for individual controls is refined when their fixture is added.
export const profiles = {
  public: ["data.ready", "data.error", "public.navigation", "public.mobile"],
  shared: [
    ...BASE_STATES,
    "access.denied",
    "shared.redacted",
    "shared.revoked",
  ],
  auth: [
    ...BASE_STATES,
    ...ACCESS_STATES,
    "auth.redirect",
    "auth.expired",
    "auth.reconnect",
  ],
  work: [
    ...BASE_STATES,
    ...ACCESS_STATES,
    ...RUN_STATES,
    ...WORKSPACE_STATES,
    ...PERMISSION_STATES,
    "chat.local-draft",
    "chat.saved",
    "chat.reconnecting",
    "chat.queued",
    "chat.inbox",
    "chat.compaction",
    "chat.read-only",
  ],
  managed: [
    ...BASE_STATES,
    ...ACCESS_STATES,
    ...RUN_STATES,
    "managed.history",
    "managed.paused",
    "managed.edit",
    "managed.confirm-delete",
    "managed.review-findings",
  ],
  billing: [
    ...BASE_STATES,
    ...ACCESS_STATES,
    ...CHECKOUT_STATES,
    "billing.currency",
    "billing.pass-replacement",
    "billing.limit",
    "billing.duplicate-callback",
  ],
  settings: [
    ...BASE_STATES,
    ...ACCESS_STATES,
    "form.dirty",
    "form.saving",
    "form.validation",
    "connection.revoked",
    "connection.expired",
    "secret.masked",
    "action.confirm",
  ],
  admin: [
    ...BASE_STATES,
    ...ACCESS_STATES,
    "admin.filtered",
    "admin.detail",
    "admin.confirm-destructive",
  ],
  boundary: ["data.loading", "data.error", "access.denied", "route.not-found"],
  shell: [
    "layout.narrow",
    "layout.split",
    "layout.wide",
    "layout.focus-return",
    "layout.keyboard",
    "layout.theme",
    "layout.offline",
  ],
  primitive: [
    "primitive.default",
    "primitive.disabled",
    "primitive.focus",
    "primitive.keyboard",
    "primitive.touch",
    "primitive.reduced-motion",
  ],
  dialog: [
    "dialog.open",
    "dialog.dismiss",
    "dialog.focus-return",
    "dialog.validation",
    "dialog.submitting",
    "dialog.error",
    "dialog.denied",
    "dialog.short-viewport",
  ],
  renderer: [
    "tool.waiting",
    "tool.running",
    "tool.settled",
    "tool.error",
    "tool.cancelled",
    "permission.awaiting",
    "tool.expanded",
    "tool.redacted",
  ],
  rail: [
    ...BASE_STATES,
    ...WORKSPACE_STATES,
    "rail.overflow-menu",
    "rail.long-path",
    "rail.split",
    "rail.read-only",
    "rail.historical-source",
    "rail.version-loading",
  ],
} as const;

type Profile = keyof typeof profiles;
type Verification = { status: "inventory-only"; fixturePath: null };
type SourceGroup = {
  profile: Profile;
  ownerArea: string;
  presentationPattern: string;
  requiredScenarios: readonly string[];
  verification: Verification;
  sourceFiles: string[];
};

function group(
  profile: Profile,
  ownerArea: string,
  presentationPattern: string,
  sourceFiles: string[],
): SourceGroup {
  return {
    profile,
    ownerArea,
    presentationPattern,
    requiredScenarios: profiles[profile],
    verification: { status: "inventory-only", fixturePath: null },
    sourceFiles: sourceFiles.sort(),
  };
}

function scan(root: string, directory: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(join(root, directory), {
    withFileTypes: true,
  })) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) result.push(...scan(root, path));
    else if (
      entry.isFile() &&
      (SOURCE.test(path) || ROUTE_BOUNDARY.test(path)) &&
      !TEST_SOURCE.test(path)
    )
      result.push(path);
  }
  return result.sort();
}

function routeProfile(path: string): Profile {
  if (!PAGE_FILE.test(path)) return "boundary";
  const route = /^app\/page\.[^/]+$/.test(path)
    ? ""
    : path.slice("app/".length).replace(PAGE_FILE, "");
  if (
    route.startsWith("[username]") ||
    route.startsWith("u/") ||
    route.startsWith("shared/")
  )
    return "shared";
  if (
    ["login", "get-started", "desktop-auth", "desktop/approve"].includes(route)
  )
    return "auth";
  if (/^(chats|sessions|codespace)(\/|$)/.test(route)) return "work";
  if (/^(github|automations)(\/|$)/.test(route)) return "managed";
  if (
    /^(billing|usage|pricing)(\/|$)/.test(route) ||
    /^(settings\/(billing|usage))$/.test(route)
  )
    return "billing";
  if (/^settings\/admin(\/|$)/.test(route)) return "admin";
  if (/^settings(\/|$)/.test(route)) return "settings";
  if (
    route === "" ||
    [
      "about",
      "ai-coding-agent",
      "compare",
      "guide",
      "model",
      "privacy",
      "terms",
    ].includes(route)
  )
    return "public";
  throw new Error(
    `Unclassified route: ${path}; assign its owner and state profile before regenerating`,
  );
}

function componentProfile(path: string): Profile {
  if (path.startsWith("app/settings/admin/")) return "admin";
  if (/^app\/(billing|pricing|usage|settings\/(billing|usage))\//.test(path))
    return "billing";
  if (path.startsWith("app/settings/")) return "settings";
  if (/^app\/(login|get-started|desktop-auth|desktop)\//.test(path))
    return "auth";
  if (/^app\/(shared|u|\[username\])\//.test(path)) return "shared";
  if (/^app\/(github|automations)\//.test(path)) return "managed";
  if (/^app\/(chats|sessions|codespace)\//.test(path)) return "work";
  if (path === "app/providers.tsx") return "shell";
  if (path.startsWith("app/")) return "public";
  if (path.startsWith("components/ui/")) return "primitive";
  if (/^components\/(landing|compare)\//.test(path)) return "public";
  if (path.startsWith("components/auth/")) return "auth";
  if (/^components\/(github|automations|managed|review)\//.test(path))
    return "managed";
  if (/^components\/(billing\/|sidebar-billing-widget)/.test(path))
    return "billing";
  if (path.startsWith("components/tool-call/renderers/")) return "renderer";
  if (
    path.startsWith("components/sidebar/") ||
    /\/[^/]*(?:sidebar|session-starter|session-drawer|session-list|command-palette|user-avatar-dropdown)[^/]*\.tsx$/.test(
      path,
    )
  )
    return "shell";
  if (path.startsWith("components/workspace/")) return "rail";
  return "work";
}

const owners: Record<Profile, [string, string]> = {
  public: ["Public discovery", "Editorial shell and compact catalog"],
  shared: [
    "Public identity and sharing",
    "Read-only content and safe redaction",
  ],
  auth: [
    "Authentication and onboarding",
    "Single-task recovery and return intent",
  ],
  work: ["Conversation and workspace", "Sable conversation / workbench"],
  managed: ["GitHub and automations", "History-first list and scoped actions"],
  billing: ["Billing and usage", "Truthful amount, state and confirmation"],
  settings: ["Account and settings", "Compact labeled rows / forms"],
  admin: ["Admin", "Role-scoped dense tables and details"],
  boundary: [
    "Web route boundaries",
    "Stable shell / loading and failure recovery",
  ],
  shell: [
    "Shared navigation shell",
    "Compact navigation and responsive regions",
  ],
  primitive: ["Design primitives", "Accessible contextual interaction"],
  dialog: [
    "Dialogs and transient decisions",
    "Focused decision and sticky footer",
  ],
  renderer: ["Tool presentation", "Compact activity row and safe detail"],
  rail: ["Workspace rail", "Dense workbench and truthful source"],
};

function grouped(paths: string[], classify: (path: string) => Profile) {
  const buckets = new Map<Profile, string[]>();
  for (const path of paths) {
    const key = classify(path);
    const bucket = buckets.get(key) ?? [];
    bucket.push(path);
    buckets.set(key, bucket);
  }
  return [...buckets.keys()]
    .sort()
    .map((key) => group(key, ...owners[key], buckets.get(key)!));
}

// Static source detection is deliberately conservative: hosts can contain
// multiple dialogs, wrappers or dynamic branches. This records detected JSX
// tags and named components, not a count of runtime dialog instances.
function modalMarkers(path: string, source: string): string[] {
  const markers = new Set<string>();
  if (/(?:dialog|modal|drawer|sheet)(?:-[^/]+)?\.tsx$/i.test(path))
    markers.add("named-file");
  for (const match of source.matchAll(
    /<\s*((?:Dialog|Modal|Drawer|Sheet)(?:Content)?|[A-Z][\w.]*(?:Dialog|Modal|Drawer|Sheet|DialogContent|DrawerContent|SheetContent))(?=[\s/>])/g,
  ))
    markers.add(match[1]!);
  if (/role\s*=\s*["']dialog["']/.test(source)) markers.add("role=dialog");
  return [...markers].sort();
}
export function buildUiCoverageRegistry(root = WEB_ROOT) {
  const app = scan(root, "app");
  const components = scan(root, "components");
  const routeSources = app.filter((path) => ROUTE_BOUNDARY.test(path));
  const allSources = [...app, ...components].sort();
  const routeSourceSet = new Set(routeSources);
  const componentSources = allSources.filter(
    (path) => !routeSourceSet.has(path),
  );
  const modalHosts = allSources.flatMap((sourceFile) => {
    const markers = modalMarkers(
      sourceFile,
      readFileSync(join(root, sourceFile), "utf8"),
    );
    return markers.length ? [{ sourceFile, markers }] : [];
  });
  const railRoot = "app/sessions/[sessionId]/chats/[chatId]/workspace/";
  const railTabs = readFileSync(join(root, railRoot, "rail-tabs.ts"), "utf8");
  const railIds = [...railTabs.matchAll(/\{\s*id:\s*"([^"]+)",\s*label:/g)].map(
    (match) => match[1]!,
  );
  const categories = {
    dialogs: {
      ...group(
        "dialog",
        ...owners.dialog,
        modalHosts.map((host) => host.sourceFile),
      ),
      detectedHosts: modalHosts,
    },
    renderers: group(
      "renderer",
      ...owners.renderer,
      componentSources.filter((path) =>
        path.startsWith("components/tool-call/renderers/"),
      ),
    ),
    rail: {
      ...group(
        "rail",
        ...owners.rail,
        componentSources.filter(
          (path) =>
            path.startsWith(railRoot) ||
            path.startsWith("components/workspace/"),
        ),
      ),
      tabIds: railIds,
    },
    sharedShell: group(
      "shell",
      ...owners.shell,
      allSources.filter(
        (path) =>
          path === "app/layout.tsx" ||
          path === "app/providers.tsx" ||
          /(?:shell|session-layout-context)\.tsx$/.test(path) ||
          /^(app\/(chats|sessions|codespace|github|automations|settings)(\/[^/]+)?\/layout\.tsx)$/.test(
            path,
          ) ||
          path.startsWith("components/sidebar/") ||
          path === "components/inbox-sidebar.tsx",
      ),
    ),
  };
  return {
    schemaVersion: 1,
    scope: "Web TSX source inventory; no visual certification",
    legacyDesktop: {
      status: "excluded-legacy-replacement-planned",
      historicalSourceRoots: [
        "apps/desktop",
        "apps/entry-desktop",
        "apps/desktop-backend",
      ],
      fixturePath: null,
    },
    verificationMatrix: {
      viewportWidths: [320, 360, 375, 390, 768, 900, 1024, 1280, 1440],
      narrowDesktopPaneWidth: 390,
      environmentScenarios: [
        "light",
        "dark",
        "system",
        "keyboard",
        "coarse-pointer",
        "short-landscape",
        "reduced-motion",
        "large-text-and-zoom",
        "long-content",
      ],
      note: "Required for applicable changed surfaces; not measured coverage.",
    },
    counts: {
      pages: routeSources.filter((path) => PAGE_FILE.test(path)).length,
      routeFiles: routeSources.length,
      componentFiles: componentSources.length,
      modalHosts: modalHosts.length,
      renderers: categories.renderers.sourceFiles.length,
      railTabs: railIds.length,
    },
    routeGroups: grouped(routeSources, routeProfile),
    componentGroups: grouped(componentSources, componentProfile),
    categories,
  };
}

export function checkUiCoverageRegistry(
  actual: unknown,
  root = WEB_ROOT,
): void {
  const expected = buildUiCoverageRegistry(root);
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error(
      "UI coverage registry drift: inspect routes, components and required scenarios; run pnpm --dir apps/web ui:coverage:generate and review the diff",
    );
}

function main() {
  if (process.argv.includes("--write")) {
    writeFileSync(
      REGISTRY,
      `${JSON.stringify(buildUiCoverageRegistry(), null, 2)}\n`,
    );
    console.log("Generated source-only UI coverage registry.");
  } else {
    checkUiCoverageRegistry(JSON.parse(readFileSync(REGISTRY, "utf8")));
    console.log(
      "UI coverage registry matches local web sources and required scenarios.",
    );
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  main();
