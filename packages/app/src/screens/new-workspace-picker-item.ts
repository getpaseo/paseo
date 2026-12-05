import type {
  DaemonClient,
  CreatePaseoWorktreeInput,
} from "@getpaseo/client/internal/daemon-client";
import type { ForgeSearchItem } from "@getpaseo/protocol/messages";
import type { ComboboxOptionModel } from "@/components/ui/combobox-options";
import { getForgePresentation } from "@/git/forge";

export interface BranchPickerDetail {
  name: string;
  /** Present only for details returned by the exact-ref lookup. */
  refName?: string;
  branchName?: string;
  remoteName?: string;
  committerDate: number;
  hasLocal?: boolean;
  hasRemote?: boolean;
  localAhead?: number;
  localBehind?: number;
}

export type PickerItem =
  | {
      kind: "branch";
      name: string;
      refName: string;
      branchName?: string;
      remoteName?: string;
      checkoutRestriction?: "branch-off-only";
      accessibilityLabel: string;
      divergenceLabel?: string;
      committerDate?: number;
    }
  | {
      kind: "github-pr";
      item: ForgeSearchItem;
    };

export type PickerCheckoutRequest = Pick<
  CreatePaseoWorktreeInput,
  "action" | "refName" | "refMode" | "checkoutSource" | "githubPrNumber"
>;

/** What a new worktree does with the picked ref: start a new branch from it, or work on it. */
export type RefAction = "branch-off" | "checkout";

/** A branch is a base to branch off by default; a pull request is checked out. */
export const DEFAULT_REF_ACTION: Record<PickerItem["kind"], RefAction> = {
  branch: "branch-off",
  "github-pr": "checkout",
};

const BRANCH_OPTION_PREFIX = "branch:";
const PR_OPTION_PREFIX = "github-pr:";
const REMOTE_TRACKING_PREFIX = "refs/remotes/";

export function branchPickerOptionId(refName: string): string {
  return `${BRANCH_OPTION_PREFIX}${refName}`;
}

function divergenceLabel(ahead: number, behind: number): string | undefined {
  const parts = [ahead > 0 ? `+${ahead}` : null, behind > 0 ? `−${behind}` : null].filter(
    (part): part is string => part !== null,
  );
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function commitCount(count: number): string {
  return `${count} ${count === 1 ? "commit" : "commits"}`;
}

function divergenceAccessibility(ahead: number, behind: number, counterpart: string): string {
  if (ahead === 0 && behind === 0) {
    return `up to date with ${counterpart}`;
  }
  if (ahead > 0 && behind > 0) {
    return `${commitCount(ahead)} ahead and ${behind} behind ${counterpart}`;
  }
  if (ahead > 0) {
    return `${commitCount(ahead)} ahead of ${counterpart}`;
  }
  return `${commitCount(behind)} behind ${counterpart}`;
}

function exactBranchPickerItem({
  detail,
  refName,
}: {
  detail: BranchPickerDetail;
  refName: string;
}): PickerItem {
  const remote = detail.remoteName ?? refQualifier(refName);
  const name = `${detail.branchName ?? branchNameFromRef(refName)} (${remote})`;
  return {
    kind: "branch",
    name,
    refName,
    ...(detail.branchName !== undefined ? { branchName: detail.branchName } : {}),
    ...(detail.remoteName !== undefined ? { remoteName: detail.remoteName } : {}),
    accessibilityLabel: `${name}, ${remote} branch`,
    committerDate: detail.committerDate,
  };
}

/** Keep exact remote rows unless the ordinary response already covers that same ref. */
export function mergeBranchPickerDetails(input: {
  normalized: readonly BranchPickerDetail[];
  exact: readonly BranchPickerDetail[];
}): BranchPickerDetail[] {
  const covered = new Set(
    input.normalized
      .filter((detail) => detail.hasRemote)
      .map((detail) => `refs/remotes/origin/${detail.name}`),
  );
  return [
    ...input.normalized,
    ...input.exact
      .filter(
        (detail) =>
          detail.name.startsWith(REMOTE_TRACKING_PREFIX) &&
          !(
            covered.has(detail.name) &&
            (detail.remoteName === "origin" || detail.remoteName === undefined)
          ),
      )
      .map(({ name, committerDate, branchName, remoteName }) => ({
        name,
        refName: name,
        committerDate,
        branchName,
        remoteName,
      })),
  ];
}

export function buildBranchPickerItems(details: readonly BranchPickerDetail[]): PickerItem[] {
  const items: PickerItem[] = [];

  for (const detail of details) {
    if (detail.refName) {
      items.push(exactBranchPickerItem({ detail, refName: detail.refName }));
      continue;
    }
    const hasKnownProvenance = detail.hasLocal !== undefined || detail.hasRemote !== undefined;
    if (!hasKnownProvenance) {
      items.push({
        kind: "branch",
        name: detail.name,
        refName: detail.name,
        accessibilityLabel: `${detail.name}, branch`,
        committerDate: detail.committerDate,
      });
      continue;
    }

    const hasLocal = detail.hasLocal === true;
    const hasRemote = detail.hasRemote === true;
    const localAhead = detail.localAhead;
    const localBehind = detail.localBehind;
    const hasDivergence =
      hasLocal && hasRemote && localAhead !== undefined && localBehind !== undefined;
    const refsDiffer = hasDivergence && (localAhead > 0 || localBehind > 0);
    // One row when the two refs point at the same commit, two rows when they differ or
    // when the divergence is unknown.
    const showsBothRefs = hasLocal && hasRemote && (!hasDivergence || refsDiffer);

    // The origin row goes first because it is the default base, and it never states
    // divergence: it is the reference point the local row is measured against.
    if (hasRemote) {
      items.push({
        kind: "branch",
        name: detail.name,
        refName: `refs/remotes/origin/${detail.name}`,
        accessibilityLabel: `${detail.name}, origin branch`,
        committerDate: detail.committerDate,
      });
    }

    if (hasLocal && (showsBothRefs || !hasRemote)) {
      const localItem: Extract<PickerItem, { kind: "branch" }> = {
        kind: "branch",
        name: showsBothRefs ? `${detail.name} (local)` : detail.name,
        refName: `refs/heads/${detail.name}`,
        accessibilityLabel: `${detail.name}, local branch`,
        committerDate: detail.committerDate,
      };
      if (hasDivergence) {
        localItem.divergenceLabel = divergenceLabel(localAhead, localBehind);
        localItem.accessibilityLabel += `, ${divergenceAccessibility(
          localAhead,
          localBehind,
          `origin ${detail.name}`,
        )}`;
      }
      items.push(localItem);
    }
  }

  return items;
}

export interface BaseRefCheckoutStatus {
  currentBranch: string | null;
  upstreamRef?: string | null;
  defaultBranchRef?: string | null;
}

// Display only. The exact ref is what every request carries; this is just how a ref reads in
// a row label, so "refs/remotes/origin/other-name" shows as "other-name".
export function branchNameFromRef(refName: string): string {
  if (refName.startsWith("refs/heads/")) return refName.slice("refs/heads/".length);
  if (refName.startsWith(REMOTE_TRACKING_PREFIX)) {
    const remainder = refName.slice(REMOTE_TRACKING_PREFIX.length);
    const separator = remainder.indexOf("/");
    return separator === -1 ? remainder : remainder.slice(separator + 1);
  }
  return refName;
}

/** The local branch a checkout would use, when its identity is known. */
export function checkoutBranchName(item: Extract<PickerItem, { kind: "branch" }>): string | null {
  if (item.branchName !== undefined) return item.branchName;
  // COMPAT(branchSuggestionIdentity): added after v0.17.4; remove after 2027-11-25.
  // Older hosts do not identify configured remotes. Never guess a non-origin holder.
  if (
    item.refName.startsWith(REMOTE_TRACKING_PREFIX) &&
    !item.refName.startsWith(`${REMOTE_TRACKING_PREFIX}origin/`)
  )
    return null;
  return branchNameFromRef(item.refName);
}

// Where a ref lives, for disambiguating two rows that would otherwise read the same.
function refQualifier(refName: string): string | null {
  if (refName.startsWith("refs/heads/")) return "local";
  if (refName.startsWith(REMOTE_TRACKING_PREFIX)) {
    const remainder = refName.slice(REMOTE_TRACKING_PREFIX.length);
    const separator = remainder.indexOf("/");
    return separator === -1 ? null : remainder.slice(0, separator);
  }
  return null;
}

// The one owner of "what do we branch off when the user picked nothing". The checkmarked
// row, the trigger label, and the created ref all read this; computing it twice is how the
// picker once showed local main while branching off something else.
//
export function defaultBasePickerItem(
  status: BaseRefCheckoutStatus,
  options: {
    forkFromCurrentBranch: boolean;
    supportsCanonicalCurrentBranch?: boolean;
    branchDetails?: readonly BranchPickerDetail[];
  } = {
    forkFromCurrentBranch: false,
  },
): PickerItem | null {
  if (options.forkFromCurrentBranch) {
    if (!status.currentBranch) return null;
    // COMPAT(checkoutCanonicalCurrentBranch): added after v0.18.1; remove after 2027-12-05.
    // Older hosts can report "heads/release" for local release when a tag collides.
    // Retain their established upstream base; without it, require an explicit picker choice.
    if (!options.supportsCanonicalCurrentBranch) {
      return status.upstreamRef ? baseBranchItem(status.upstreamRef, "upstream") : null;
    }
    return baseBranchItem(`refs/heads/${status.currentBranch}`, "local");
  }
  if (status.defaultBranchRef !== undefined) {
    if (!status.defaultBranchRef) return null;
    const item = baseBranchItem(status.defaultBranchRef, "default");
    const detail = options.branchDetails?.find(
      (entry) => (entry.refName ?? entry.name) === status.defaultBranchRef,
    );
    return detail?.branchName
      ? { ...item, branchName: detail.branchName, remoteName: detail.remoteName }
      : item;
  }
  // COMPAT(defaultBranchRef): added in v0.16.0, remove after 2027-05-13 once the
  // daemon floor sends defaultBranchRef. Older hosts retain their current-branch default.
  const currentBranch = status.currentBranch;
  if (!currentBranch) return null;
  // COMPAT(checkoutUpstreamRef): added in v0.2.6, remove after 2027-02-01 once the daemon
  // floor sends upstreamRef. Daemons that predate it omit the field, which lands on the
  // local ref — the base those daemons always used.
  const refName = status.upstreamRef ?? `refs/heads/${currentBranch}`;
  // The upstream branch can be named differently from the local one, so the row reads the
  // ref rather than the branch the user happens to be on.
  return baseBranchItem(refName, status.upstreamRef ? "upstream" : "local");
}

/** Submission also resolves identity when the picker has never been opened. */
export async function resolveCheckoutPickerItem({
  item,
  action,
  client,
  cwd,
}: {
  item: PickerItem | null;
  action: RefAction;
  client: Pick<DaemonClient, "getBranchSuggestions">;
  cwd: string;
}): Promise<PickerItem | null> {
  if (!item || item.kind !== "branch" || action !== "checkout") return item;
  if (item.checkoutRestriction === "branch-off-only") {
    throw new Error("Choose Branch off to create a workspace from this starting ref.");
  }
  if (item.branchName !== undefined || !item.refName.startsWith(REMOTE_TRACKING_PREFIX))
    return item;
  const suggestions = await client.getBranchSuggestions({
    cwd,
    refMode: "exact",
    query: item.refName,
    limit: 1,
  });
  const detail = suggestions.branchDetails?.find((entry) => entry.name === item.refName);
  return detail?.branchName
    ? { ...item, branchName: detail.branchName, remoteName: detail.remoteName }
    : item;
}

function baseBranchItem(
  refName: string,
  qualifier: string,
): Extract<PickerItem, { kind: "branch" }> {
  const name = branchNameFromRef(refName);
  const checkoutSupported =
    !refName.startsWith("refs/") ||
    refName.startsWith("refs/heads/") ||
    refName.startsWith(REMOTE_TRACKING_PREFIX);
  return {
    kind: "branch",
    name,
    refName,
    ...(checkoutSupported ? {} : { checkoutRestriction: "branch-off-only" as const }),
    accessibilityLabel: `${name}, ${qualifier} branch`,
  };
}

export function pickerItemToCheckoutRequest(
  item: PickerItem | null,
  action: RefAction = item ? DEFAULT_REF_ACTION[item.kind] : "branch-off",
): PickerCheckoutRequest | undefined {
  if (!item) return undefined;
  switch (item.kind) {
    case "branch":
      return {
        action,
        refName: item.refName,
        ...(action === "checkout" ? { refMode: "exact" as const } : {}),
      };
    case "github-pr": {
      const headRefName = item.item.headRefName?.trim();
      const forge = item.item.forge ?? "github";
      return {
        action,
        ...(headRefName ? { refName: headRefName } : {}),
        checkoutSource: {
          kind: "change_request",
          forge,
          number: item.item.number,
          ...(item.item.projectPath ? { projectPath: item.item.projectPath } : {}),
        },
        ...(forge === "github"
          ? {
              // COMPAT(githubPrNumber): send the legacy GitHub checkout input
              // to daemons predating checkoutSource. Remove after 2027-01-17
              // once the supported daemon floor is >= v0.2.0.
              githubPrNumber: item.item.number,
            }
          : {}),
      };
    }
  }
}

/**
 * Whether creating a worktree from this request cuts a new branch. No request at all (a detached
 * HEAD gives the screen no default base) cuts one from the repository's default branch. A request
 * with no action is read as the daemon reads it: a change request is checked out.
 */
export function startsNewBranch(request: PickerCheckoutRequest | undefined): boolean {
  if (!request) return true;
  if (request.action) return request.action === "branch-off";
  return !request.checkoutSource && request.githubPrNumber === undefined;
}

/**
 * The rows of one ref list. Checking out works on the local branch, so the origin and local rows
 * of a branch are one choice there. Other remotes keep their distinct ref and label. Keep the selected
 * row's id so its checkmark stays.
 */
export function refListOptions(input: {
  options: readonly ComboboxOptionModel[];
  itemById: ReadonlyMap<string, PickerItem>;
  selectedOptionId: string;
  kind: PickerItem["kind"];
  action: RefAction;
}): ComboboxOptionModel[] {
  const { options, itemById, selectedOptionId, kind, action } = input;
  const ofKind = options.filter((option) => itemById.get(option.id)?.kind === kind);
  if (kind !== "branch" || action !== "checkout") return ofKind;
  const rowByBranch = new Map<string, ComboboxOptionModel>();
  for (const option of ofKind) {
    const item = itemById.get(option.id);
    if (item?.kind !== "branch") continue;
    if (
      item.refName.startsWith(REMOTE_TRACKING_PREFIX) &&
      (!item.refName.startsWith(`${REMOTE_TRACKING_PREFIX}origin/`) ||
        (item.remoteName !== undefined && item.remoteName !== "origin"))
    ) {
      rowByBranch.set(option.id, option);
      continue;
    }
    const branchName = branchNameFromRef(item.refName);
    if (rowByBranch.has(branchName) && option.id !== selectedOptionId) continue;
    rowByBranch.set(branchName, { ...option, label: branchName });
  }
  return [...rowByBranch.values()];
}

export function prPickerOptionId(number: number): string {
  return `${PR_OPTION_PREFIX}${number}`;
}

export function pickerOptionId(item: PickerItem): string {
  return item.kind === "branch"
    ? branchPickerOptionId(item.refName)
    : prPickerOptionId(item.item.number);
}

function formatPrLabel(item: Pick<ForgeSearchItem, "forge" | "number" | "title">): string {
  const presentation = getForgePresentation(item.forge ?? "github");
  return `${presentation.numberPrefix}${item.number} ${item.title}`;
}

export function pickerItemLabel(item: PickerItem): string {
  return item.kind === "branch" ? item.name : formatPrLabel(item.item);
}

export interface PickerOptionData {
  options: ComboboxOptionModel[];
  itemById: Map<string, PickerItem>;
  selectedOptionId: string;
}

interface TimedOption {
  option: ComboboxOptionModel;
  timestamp: number;
}

export function buildPickerOptionData(input: {
  branchDetails: readonly BranchPickerDetail[];
  prItems: readonly ForgeSearchItem[];
  baseItem: PickerItem | null;
}): PickerOptionData {
  const itemById = new Map<string, PickerItem>();
  const timedOptions: TimedOption[] = [];

  for (const branch of buildBranchPickerItems(input.branchDetails)) {
    if (branch.kind !== "branch") continue;
    const id = branchPickerOptionId(branch.refName);
    itemById.set(id, branch);
    timedOptions.push({
      option: { id, label: pickerItemLabel(branch) },
      timestamp: branch.committerDate ?? 0,
    });
  }

  for (const pr of input.prItems) {
    if (!pr.headRefName) continue;
    const id = prPickerOptionId(pr.number);
    itemById.set(id, { kind: "github-pr", item: pr });
    const updatedAtMs = pr.updatedAt ? Date.parse(pr.updatedAt) : 0;
    const timestamp = Number.isNaN(updatedAtMs) ? 0 : Math.floor(updatedAtMs / 1000);
    timedOptions.push({
      option: { id, label: formatPrLabel(pr), searchText: pr.body ?? undefined },
      timestamp,
    });
  }

  const baseItem = input.baseItem;
  if (!baseItem) {
    timedOptions.sort((a, b) => b.timestamp - a.timestamp);
    return { options: timedOptions.map((t) => t.option), itemById, selectedOptionId: "" };
  }

  const selectedOptionId = pickerOptionId(baseItem);
  if (!itemById.has(selectedOptionId)) {
    // The label lives on the item, so the row and the trigger read it from the same place.
    const labeledItem = disambiguate(baseItem, timedOptions);
    itemById.set(selectedOptionId, labeledItem);
    timedOptions.push({
      option: {
        id: selectedOptionId,
        label: pickerItemLabel(labeledItem),
        ...(labeledItem.kind === "github-pr"
          ? { searchText: labeledItem.item.body ?? undefined }
          : {}),
      },
      // The base sorts first: it is what a workspace is created from unless you pick something.
      timestamp: Number.POSITIVE_INFINITY,
    });
  }

  timedOptions.sort((a, b) => b.timestamp - a.timestamp);
  return { options: timedOptions.map((t) => t.option), itemById, selectedOptionId };
}

// Two rows reading "main" would be a coin flip for the user, so the added row says where its
// ref lives. Only when it collides — a lone row needs no qualifier.
function disambiguate(item: PickerItem, existing: readonly TimedOption[]): PickerItem {
  if (item.kind !== "branch") return item;
  if (!existing.some((entry) => entry.option.label === item.name)) return item;
  const qualifier = refQualifier(item.refName);
  if (!qualifier) return item;
  const name = `${item.name} (${qualifier})`;
  return {
    ...item,
    name,
    // Accessibility labels are built as `${name}${suffix}`, so re-prefixing keeps the spoken
    // label and the visible one the same string.
    accessibilityLabel: `${name}${item.accessibilityLabel.slice(item.name.length)}`,
  };
}
