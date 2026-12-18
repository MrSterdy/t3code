import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { sortChecks } from "@t3tools/source-control-core/server/pullRequestChecks";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import {
  IsoDateTime,
  PositiveInt,
  TrimmedNonEmptyString,
  type PullRequestActor,
  type PullRequestCheck,
  type PullRequestChecksState,
  type PullRequestComment,
  type PullRequestReviewDecision,
  type PullRequestReviewerCandidate,
  type PullRequestReviewThread,
  type PullRequestState,
  type PullRequestViewerPermissions,
} from "@t3tools/contracts";
import type {
  ProviderChangeRequest,
  ProviderChangeRequestActivity,
  ProviderCheck,
  ProviderDiffSlice,
} from "@t3tools/source-control-core/server/PullRequestProvider";

const FlexCount = Schema.Union([Schema.Number, Schema.String]).pipe(
  Schema.decodeTo(
    Schema.Number,
    SchemaTransformation.transform({
      decode: (value) => {
        const parsed = typeof value === "number" ? value : Number(value);
        return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : 0;
      },
      encode: (value) => value,
    }),
  ),
);

export const UserEmbedded = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
});
export type UserEmbedded = typeof UserEmbedded.Type;

export const UserProfile = Schema.Struct({
  id: Schema.String,
  username: TrimmedNonEmptyString,
  display_name: Schema.optional(Schema.NullOr(Schema.String)),
  avatar: Schema.optional(
    Schema.NullOr(Schema.Struct({ url: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
});
export type UserProfile = typeof UserProfile.Type;

export const SourceCraftLabel = Schema.Struct({
  id: Schema.String,
  slug: Schema.optional(Schema.String),
  name: TrimmedNonEmptyString,
  color: Schema.optional(Schema.NullOr(Schema.String)),
});
export type SourceCraftLabel = typeof SourceCraftLabel.Type;

export const SourceCraftLabelsPage = Schema.Struct({
  items: Schema.optional(Schema.Array(SourceCraftLabel)),
  labels: Schema.optional(Schema.Array(SourceCraftLabel)),
  next_page_token: Schema.optional(Schema.NullOr(Schema.String)),
});

export const PullRequestBranch = Schema.Struct({
  label: Schema.optional(Schema.NullOr(Schema.String)),
  ref: Schema.optional(Schema.NullOr(Schema.String)),
  sha: Schema.optional(Schema.NullOr(Schema.String)),
});

export const SourceCraftPull = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  title: TrimmedNonEmptyString,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.optional(Schema.NullOr(UserEmbedded)),
  source_branch: Schema.String,
  target_branch: Schema.String,
  source: Schema.optional(Schema.NullOr(PullRequestBranch)),
  target: Schema.optional(Schema.NullOr(PullRequestBranch)),
  status: Schema.String,
  created_at: IsoDateTime,
  updated_at: IsoDateTime,
  merge_info: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        merger: Schema.optional(Schema.NullOr(UserEmbedded)),
        target_commit_hash: Schema.optional(Schema.NullOr(Schema.String)),
        merge_commit_hash: Schema.optional(Schema.NullOr(Schema.String)),
        error: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  labels: Schema.optional(Schema.NullOr(Schema.Array(SourceCraftLabel))),
  repository: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        id: Schema.String,
        slug: Schema.String,
        organization: Schema.optional(
          Schema.NullOr(Schema.Struct({ id: Schema.String, slug: Schema.String })),
        ),
      }),
    ),
  ),
});
export type SourceCraftPull = typeof SourceCraftPull.Type;

export const SourceCraftPullsPage = Schema.Struct({
  pull_requests: Schema.optional(Schema.Array(SourceCraftPull)),
  next_page_token: Schema.optional(Schema.NullOr(Schema.String)),
});

export const SourceCraftReviewer = Schema.Struct({
  user: UserEmbedded,
  review_decision: Schema.optional(Schema.NullOr(Schema.String)),
  created_at: Schema.optional(Schema.NullOr(IsoDateTime)),
  updated_at: Schema.optional(Schema.NullOr(IsoDateTime)),
});
export type SourceCraftReviewer = typeof SourceCraftReviewer.Type;

export const SourceCraftReviewersPage = Schema.Struct({
  reviewers: Schema.optional(Schema.Array(SourceCraftReviewer)),
  next_page_token: Schema.optional(Schema.NullOr(Schema.String)),
});

export const SourceCraftCommentAnchor = Schema.Struct({
  path: Schema.optional(Schema.NullOr(Schema.String)),
  position: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        from: Schema.optional(Schema.NullOr(Schema.Int)),
        to: Schema.optional(Schema.NullOr(Schema.Int)),
        side: Schema.optional(Schema.NullOr(Schema.String)),
        outdated: Schema.optional(Schema.NullOr(Schema.Boolean)),
      }),
    ),
  ),
});

export const SourceCraftPullComment = Schema.Struct({
  id: TrimmedNonEmptyString,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  parent_id: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.optional(Schema.NullOr(UserEmbedded)),
  created_at: IsoDateTime,
  updated_at: Schema.optional(Schema.NullOr(IsoDateTime)),
  is_deleted: Schema.optional(Schema.Boolean),
  is_published: Schema.optional(Schema.Boolean),
  is_resolved: Schema.optional(Schema.Boolean),
  is_outdated: Schema.optional(Schema.Boolean),
  need_resolution: Schema.optional(Schema.Boolean),
  resolution_state: Schema.optional(Schema.NullOr(Schema.String)),
  anchor: Schema.optional(Schema.NullOr(SourceCraftCommentAnchor)),
});
export type SourceCraftPullComment = typeof SourceCraftPullComment.Type;

export const SourceCraftPullCommentsPage = Schema.Struct({
  comments: Schema.optional(Schema.Array(SourceCraftPullComment)),
  next_page_token: Schema.optional(Schema.NullOr(Schema.String)),
});

export const SourceCraftPullFile = Schema.Struct({
  filename: Schema.NonEmptyString,
  previous_filename: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  additions: Schema.optional(FlexCount),
  deletions: Schema.optional(FlexCount),
  changes: Schema.optional(FlexCount),
  patch: Schema.optional(Schema.NullOr(Schema.String)),
  patch_error: Schema.optional(Schema.NullOr(Schema.String)),
});
export type SourceCraftPullFile = typeof SourceCraftPullFile.Type;

export const SourceCraftPullFilesPage = Schema.Struct({
  files: Schema.optional(Schema.Array(SourceCraftPullFile)),
  next_page_token: Schema.optional(Schema.NullOr(Schema.String)),
});

export const SourceCraftMergeChecks = Schema.Struct({
  code_review: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        status: Schema.optional(Schema.NullOr(Schema.String)),
        disabled: Schema.optional(Schema.Boolean),
        total_approves: Schema.optional(Schema.Number),
        need_approves: Schema.optional(Schema.Number),
      }),
    ),
  ),
  conflicts: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        status: Schema.optional(Schema.NullOr(Schema.String)),
        conflicts: Schema.optional(
          Schema.NullOr(
            Schema.Array(
              Schema.Struct({
                conflict_type: Schema.optional(Schema.String),
                path: Schema.optional(Schema.String),
                message: Schema.optional(Schema.String),
              }),
            ),
          ),
        ),
        error: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  ci_workflows: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          status: Schema.optional(Schema.NullOr(Schema.String)),
          disabled: Schema.optional(Schema.Boolean),
          run_id: Schema.optional(Schema.NullOr(Schema.String)),
          run_slug: Schema.optional(Schema.NullOr(Schema.String)),
          workflow_id: Schema.optional(Schema.NullOr(Schema.String)),
          workflow_slug: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
  ),
  config_validations: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          status: Schema.optional(Schema.NullOr(Schema.String)),
          file_path: Schema.optional(Schema.NullOr(Schema.String)),
          error: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
  ),
});
export type SourceCraftMergeChecks = typeof SourceCraftMergeChecks.Type;

export const SourceCraftCiCube = Schema.Struct({
  id: Schema.optional(Schema.String),
  slug: Schema.String,
  status: Schema.optional(Schema.NullOr(Schema.String)),
});

export const SourceCraftCiTask = Schema.Struct({
  id: Schema.optional(Schema.String),
  slug: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  cubes: Schema.optional(Schema.NullOr(Schema.Array(Schema.NullOr(SourceCraftCiCube)))),
});

export const SourceCraftCiWorkflow = Schema.Struct({
  id: Schema.optional(Schema.String),
  slug: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  tasks: Schema.optional(Schema.NullOr(Schema.Array(Schema.NullOr(SourceCraftCiTask)))),
});

export const SourceCraftCiRun = Schema.Struct({
  id: Schema.optional(Schema.String),
  slug: Schema.String,
  status: Schema.optional(Schema.NullOr(Schema.String)),
  workflows: Schema.optional(Schema.NullOr(Schema.Array(Schema.NullOr(SourceCraftCiWorkflow)))),
});
export type SourceCraftCiRun = typeof SourceCraftCiRun.Type;

export const SourceCraftContributorsPage = Schema.Struct({
  contributors: Schema.optional(Schema.Array(UserProfile)),
  next_page_token: Schema.optional(Schema.NullOr(Schema.String)),
});

export const SourceCraftMergeOperation = Schema.Struct({
  operation_id: Schema.String,
  status_url: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.String,
  error: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        error_code: Schema.optional(Schema.NullOr(Schema.String)),
        message: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});
export type SourceCraftMergeOperation = typeof SourceCraftMergeOperation.Type;

export function parsePullNumber(slug: string): typeof PositiveInt.Type | null {
  if (!/^[1-9]\d{0,9}$/u.test(slug.trim())) return null;
  const parsed = Number(slug.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? PositiveInt.make(parsed) : null;
}

export function mapPullState(status: string): {
  readonly state: PullRequestState;
  readonly isDraft: boolean;
} {
  switch (status.toLowerCase()) {
    case "draft":
      return { state: "open", isDraft: true };
    case "merged":
      return { state: "merged", isDraft: false };
    case "discarded":
    case "closed":
      return { state: "closed", isDraft: false };
    default:
      return { state: "open", isDraft: false };
  }
}

export function toActor(user: UserEmbedded | null | undefined): PullRequestActor | null {
  if (!user || user.slug.trim().length === 0) return null;
  return {
    login: user.slug,
    name: null,
    avatarUrl: null,
  };
}

export function toProfileActor(profile: UserProfile): PullRequestActor {
  return {
    login: profile.username,
    name: profile.display_name ?? null,
    avatarUrl: profile.avatar?.url ?? null,
  };
}

export function toReviewDecision(
  reviewers: ReadonlyArray<SourceCraftReviewer>,
  mergeChecks?: SourceCraftMergeChecks | null,
): PullRequestReviewDecision | null {
  const decisions = reviewers.map((r) => r.review_decision?.toLowerCase() ?? "");
  if (decisions.includes("block")) return "changes-requested";
  if (mergeChecks?.code_review?.status === "success") return "approved";
  if (decisions.includes("approve") || decisions.includes("trust")) return "approved";
  if (reviewers.length > 0 || mergeChecks?.code_review?.status === "in_progress") {
    return "review-required";
  }
  return null;
}

export function toChangeRequest(
  pull: SourceCraftPull,
  target: { readonly host: string; readonly repository: string },
  reviewers: ReadonlyArray<SourceCraftReviewer> = [],
): ProviderChangeRequest | null {
  const number = parsePullNumber(pull.slug);
  if (number === null) return null;
  const { state, isDraft } = mapPullState(pull.status);
  return {
    number,
    title: pull.title,
    url: `https://${target.host}/${target.repository}/pulls/${number}`,
    author: toActor(pull.author),
    headBranch: pull.source_branch,
    baseBranch: pull.target_branch,
    state,
    isDraft,
    mergeability: "unknown",
    additions: 0,
    deletions: 0,
    createdAt: pull.created_at,
    closedAt: state === "closed" ? pull.updated_at : null,
    mergedAt: state === "merged" ? pull.updated_at : null,
    updatedAt: pull.updated_at,
    reviewRequestLogins: reviewers
      .map((reviewer) => reviewer.user.slug)
      .filter((slug) => slug.length > 0),
    labels: (pull.labels ?? []).map((label) => ({
      name: label.name,
      color: label.color ?? null,
    })),
    reviewDecision: reviewers.length > 0 ? toReviewDecision(reviewers) : null,
  };
}

export function toViewerPermissions(
  pull: SourceCraftPull,
  viewerLogin: string | null,
  mergeChecks?: SourceCraftMergeChecks | null,
): PullRequestViewerPermissions {
  const { state, isDraft } = mapPullState(pull.status);
  const isMerging = pull.status.toLowerCase() === "merging";
  const isAuthor =
    viewerLogin !== null &&
    pull.author?.slug != null &&
    pull.author.slug.toLowerCase() === viewerLogin.toLowerCase();
  const hasConflicts = mergeChecks?.conflicts?.status === "failure";
  const actions: Array<"ready" | "draft" | "close" | "reopen" | "merge"> = [];
  if (state === "open") {
    actions.push(isDraft ? "ready" : "draft", "close");
    if (!isDraft && !isMerging && !hasConflicts) {
      actions.push("merge");
    }
  } else if (state === "closed") {
    actions.push("reopen");
  }
  return {
    actions,
    stackRebase: false,
    comment: true,
    resolve: true,
    verdicts: isAuthor ? ["comment"] : ["approve", "request-changes", "comment"],
    requestReviewers: state === "open",
    labels: state === "open",
    editChangeRequest: state !== "merged",
    updateMethods: [],
  };
}

function mapCiStatus(status: string | null | undefined): PullRequestCheck["status"] {
  switch ((status ?? "").toLowerCase()) {
    case "success":
      return "success";
    case "failed":
    case "timeout":
    case "rejected":
    case "failure":
      return "failure";
    case "canceled":
    case "cancelled":
      return "cancelled";
    case "skipped":
      return "skipped";
    case "awaiting_approval":
      return "action-required";
    case "created":
    case "prepared":
    case "processing":
    case "in_progress":
    default:
      return "pending";
  }
}

export function encodeCheckNativeId(parts: {
  readonly runSlug: string;
  readonly workflowSlug: string;
  readonly taskSlug?: string;
  readonly cubeSlug?: string;
  readonly branch?: string;
  readonly headSha?: string;
}): string {
  return JSON.stringify(parts);
}

export function decodeCheckNativeId(nativeId: string | undefined): {
  readonly runSlug: string;
  readonly workflowSlug: string;
  readonly taskSlug?: string;
  readonly cubeSlug?: string;
  readonly branch?: string;
  readonly headSha?: string;
} | null {
  if (!nativeId) return null;
  try {
    const parsed = JSON.parse(nativeId) as Record<string, unknown>;
    if (typeof parsed.runSlug !== "string" || typeof parsed.workflowSlug !== "string") return null;
    return {
      runSlug: parsed.runSlug,
      workflowSlug: parsed.workflowSlug,
      ...(typeof parsed.taskSlug === "string" ? { taskSlug: parsed.taskSlug } : {}),
      ...(typeof parsed.cubeSlug === "string" ? { cubeSlug: parsed.cubeSlug } : {}),
      ...(typeof parsed.branch === "string" ? { branch: parsed.branch } : {}),
      ...(typeof parsed.headSha === "string" ? { headSha: parsed.headSha } : {}),
    };
  } catch {
    return null;
  }
}

export function toChecks(input: {
  readonly host: string;
  readonly repository: string;
  readonly mergeChecks: SourceCraftMergeChecks | null;
  readonly runs: ReadonlyArray<SourceCraftCiRun>;
  readonly branch?: string;
  readonly headSha?: string;
}): ReadonlyArray<ProviderCheck> {
  const checks: Array<ProviderCheck> = [];
  const runsBySlug = new Map(input.runs.map((run) => [run.slug, run]));
  const headFields = {
    ...(input.branch ? { branch: input.branch } : {}),
    ...(input.headSha ? { headSha: input.headSha } : {}),
  };

  for (const wf of input.mergeChecks?.ci_workflows ?? []) {
    if (wf.disabled) continue;
    const workflowSlug = wf.workflow_slug ?? wf.workflow_id ?? "workflow";
    const runSlug = wf.run_slug ?? wf.run_id ?? null;
    const run = runSlug ? runsBySlug.get(runSlug) : undefined;
    const detailedWorkflow = run?.workflows?.find(
      (candidate) => candidate != null && candidate.slug === workflowSlug,
    );
    const baseUrl = runSlug
      ? `https://${input.host}/${input.repository}/cicd/runs/${encodeURIComponent(runSlug)}`
      : `https://${input.host}/${input.repository}/cicd`;

    let expanded = false;
    if (detailedWorkflow?.tasks && detailedWorkflow.tasks.length > 0 && runSlug) {
      for (const task of detailedWorkflow.tasks) {
        if (!task) continue;
        const cubes = (task.cubes ?? []).filter((c): c is NonNullable<typeof c> => c != null);
        if (cubes.length > 0) {
          for (const cube of cubes) {
            expanded = true;
            checks.push({
              name: `${workflowSlug} / ${task.slug} / ${cube.slug}`,
              status: mapCiStatus(cube.status ?? task.status ?? wf.status),
              description: detailedWorkflow.description ?? null,
              url: baseUrl,
              nativeId: encodeCheckNativeId({
                runSlug,
                workflowSlug,
                taskSlug: task.slug,
                cubeSlug: cube.slug,
                ...headFields,
              }),
            });
          }
        } else {
          expanded = true;
          checks.push({
            name: `${workflowSlug} / ${task.slug}`,
            status: mapCiStatus(task.status ?? wf.status),
            description: detailedWorkflow.description ?? null,
            url: baseUrl,
            nativeId: encodeCheckNativeId({
              runSlug,
              workflowSlug,
              taskSlug: task.slug,
              ...headFields,
            }),
          });
        }
      }
    }
    if (!expanded) {
      checks.push({
        name: workflowSlug,
        status: mapCiStatus(wf.status),
        description: null,
        url: baseUrl,
        ...(runSlug
          ? { nativeId: encodeCheckNativeId({ runSlug, workflowSlug, ...headFields }) }
          : {}),
      });
    }
  }

  for (const validation of input.mergeChecks?.config_validations ?? []) {
    if (!validation.status) continue;
    checks.push({
      name: validation.file_path ? `Config: ${validation.file_path}` : "Config validation",
      status: mapCiStatus(validation.status),
      description: validation.error ?? null,
      url: null,
    });
  }

  return sortChecks(checks);
}

export function checksStateOf(
  checks: ReadonlyArray<PullRequestCheck>,
): PullRequestChecksState | null {
  const statuses = new Set(checks.map((check) => check.status));
  if (statuses.has("failure") || statuses.has("cancelled")) return "failing";
  if (statuses.has("pending") || statuses.has("action-required")) return "pending";
  return statuses.has("success") ? "passing" : null;
}

export function toReviewerCandidates(input: {
  readonly contributors: ReadonlyArray<UserProfile>;
  readonly reviewers: ReadonlyArray<SourceCraftReviewer>;
  readonly authorId: string | null;
}): ReadonlyArray<PullRequestReviewerCandidate> {
  const requestedIds = new Set(input.reviewers.map((r) => r.user.id));
  const seen = new Set<string>();
  const candidates: Array<PullRequestReviewerCandidate> = [];

  for (const profile of input.contributors) {
    if (profile.id === input.authorId || seen.has(profile.id)) continue;
    seen.add(profile.id);
    candidates.push({
      ...toProfileActor(profile),
      id: profile.id,
      kind: "user",
      isRequested: requestedIds.has(profile.id),
    });
  }
  for (const reviewer of input.reviewers) {
    if (reviewer.user.id === input.authorId || seen.has(reviewer.user.id)) continue;
    const actor = toActor(reviewer.user);
    if (!actor) continue;
    seen.add(reviewer.user.id);
    candidates.push({
      ...actor,
      id: reviewer.user.id,
      kind: "user",
      isRequested: true,
    });
  }
  return candidates;
}

const DECISION_STATES: Readonly<Record<string, PullRequestComment["reviewState"]>> = {
  approve: "approved",
  trust: "approved",
  block: "changes_requested",
  abstain: "commented",
};

export function toActivity(input: {
  readonly comments: ReadonlyArray<SourceCraftPullComment>;
  readonly reviewers: ReadonlyArray<SourceCraftReviewer>;
  readonly viewerLogin: string | null;
  readonly commentsTruncated: boolean;
}): ProviderChangeRequestActivity {
  const visible = input.comments
    .filter((comment) => comment.is_deleted !== true && comment.is_published !== false)
    .toSorted((a, b) => a.created_at.localeCompare(b.created_at));

  const byId = new Map(visible.map((comment) => [comment.id, comment]));
  const rootIdOf = (comment: SourceCraftPullComment): string => {
    let current = comment;
    const visited = new Set<string>([current.id]);
    while (current.parent_id && byId.has(current.parent_id) && !visited.has(current.parent_id)) {
      current = byId.get(current.parent_id)!;
      visited.add(current.id);
    }
    return current.id;
  };

  const toRemark = (comment: SourceCraftPullComment) => ({
    id: comment.id,
    author: toActor(comment.author),
    body: comment.body ?? "",
    createdAt: comment.created_at,
    url: null,
    canEdit:
      input.viewerLogin !== null &&
      comment.author?.slug != null &&
      comment.author.slug.toLowerCase() === input.viewerLogin.toLowerCase(),
  });

  const groups = new Map<string, Array<SourceCraftPullComment>>();
  for (const comment of visible) {
    const root = byId.get(rootIdOf(comment)) ?? comment;
    const path = root.anchor?.path;
    const line = root.anchor?.position?.to ?? root.anchor?.position?.from ?? null;
    if (!path || line === null || line < 1) continue;
    const key = root.id;
    groups.set(key, [...(groups.get(key) ?? []), comment]);
  }

  const reviewThreads: Array<PullRequestReviewThread> = [...groups.values()].map((group) => {
    const root = group[0]!;
    const pos = root.anchor?.position;
    const line = pos?.to ?? pos?.from ?? 1;
    const side = pos?.side === "target" ? ("left" as const) : ("right" as const);
    const isResolved = root.is_resolved === true || root.resolution_state === "resolved";
    return {
      id: root.id,
      path: root.anchor!.path!,
      line,
      side,
      isResolved,
      isOutdated: root.is_outdated === true || pos?.outdated === true,
      canResolve: true,
      comments: group.map(toRemark),
    };
  });

  const comments: Array<PullRequestComment> = [
    ...visible.map((comment) => {
      const root = byId.get(rootIdOf(comment)) ?? comment;
      const path = root.anchor?.path ?? null;
      return {
        ...toRemark(comment),
        kind: path === null ? ("issue-comment" as const) : ("review-comment" as const),
        path,
        reviewState: null,
      };
    }),
    ...input.reviewers.flatMap((reviewer): Array<PullRequestComment> => {
      const decision = reviewer.review_decision?.toLowerCase();
      if (!decision || !(decision in DECISION_STATES)) return [];
      const createdAt = reviewer.updated_at ?? reviewer.created_at;
      if (!createdAt) return [];
      return [
        {
          id: `review:${reviewer.user.id}:${decision}`,
          kind: "review",
          author: toActor(reviewer.user),
          body: "",
          createdAt,
          url: null,
          path: null,
          reviewState: DECISION_STATES[decision] ?? null,
        },
      ];
    }),
  ];

  return {
    comments: comments.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt)),
    commentCount: comments.length,
    commentsTruncated: input.commentsTruncated,
    reviewThreads,
    commits: [],
  };
}

const quotePatchPath = (path: string) => {
  const quoted = quoteGitPatchPath(path);
  return quoted.startsWith('"') || !/\s$/u.test(path) ? quoted : `"${quoted}"`;
};

export function toDiff(
  files: ReadonlyArray<SourceCraftPullFile>,
  nextCursor: string | null,
): ProviderDiffSlice {
  const chunks: Array<string> = [];
  const omittedFileStats: Array<{ path: string; additions: number; deletions: number }> = [];

  for (const file of files) {
    const oldPath = file.previous_filename || file.filename;
    const a = quotePatchPath(`a/${oldPath}`);
    const b = quotePatchPath(`b/${file.filename}`);
    const before = file.status === "added" ? "/dev/null" : a;
    const after = file.status === "removed" ? "/dev/null" : b;
    const lines = [`diff --git ${a} ${b}`];

    if (file.status === "added") lines.push("new file mode 100644");
    if (file.status === "removed") lines.push("deleted file mode 100644");
    if (file.status === "renamed") {
      const hasChanges =
        (file.additions ?? 0) > 0 || (file.deletions ?? 0) > 0 || Boolean(file.patch);
      lines.push(
        `similarity index ${hasChanges ? 0 : 100}%`,
        `rename from ${quotePatchPath(oldPath)}`,
        `rename to ${quotePatchPath(file.filename)}`,
      );
    }

    if (file.patch_error === "binary") {
      lines.push(`Binary files ${before} and ${after} differ`);
    } else if (file.patch_error) {
      omittedFileStats.push({
        path: file.filename,
        additions: file.additions ?? 0,
        deletions: file.deletions ?? 0,
      });
    } else if (file.patch && file.patch.length > 0) {
      const normalized = file.patch.replace(/\r\n/gu, "\n").replace(/\n$/u, "");
      if (normalized.startsWith("diff --git ")) {
        chunks.push(normalized);
        continue;
      }
      if (!normalized.startsWith("--- ")) {
        lines.push(`--- ${before}`, `+++ ${after}`);
      }
      lines.push(normalized);
    }

    chunks.push(lines.join("\n"));
  }

  return {
    patch: chunks.length === 0 ? "" : `${chunks.join("\n")}\n`,
    truncated: omittedFileStats.length > 0,
    nextCursor,
    ...(omittedFileStats.length === 0 ? {} : { omittedFileStats }),
  };
}
