/** SourceCraft issues over `https://api.sourcecraft.tech`. */
import {
  IsoDateTime,
  IssueTrackerKind,
  TrimmedNonEmptyString,
  type IssueCapabilities,
  type IssueComment,
  type IssueLinkedPullRequest,
  type IssueReaction,
  type IssueReactionContent,
  type IssueState,
} from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueScopeTarget,
  type IssueTrackerApi,
  type TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as SourceCraftApi from "./SourceCraftApi.ts";
import * as SourceCraftHosts from "./sourceCraftHosts.ts";
import * as Json from "./sourceCraftPullRequestJson.ts";

const KIND = IssueTrackerKind.make("sourcecraft");
const PAGE_SIZE = 100;
const MAX_PAGES = 10;

const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: true,
  templates: false,
  linkedPullRequests: true,
  events: false,
  search: true,
};

const IssueStatusSchema = Schema.Struct({
  id: Schema.String,
  slug: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  status_type: Schema.String,
});
type IssueStatusSchema = typeof IssueStatusSchema.Type;

const IssueStatusesPage = Schema.Struct({
  statuses: Schema.optional(Schema.Array(IssueStatusSchema)),
  next_page_token: Schema.optional(Schema.NullOr(Schema.String)),
});

const SourceCraftIssueSchema = Schema.Struct({
  id: Schema.String,
  slug: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  status: IssueStatusSchema,
  author: Schema.optional(Schema.NullOr(Json.UserEmbedded)),
  assignee: Schema.optional(Schema.NullOr(Json.UserEmbedded)),
  created_at: IsoDateTime,
  updated_at: IsoDateTime,
  labels: Schema.optional(Schema.NullOr(Schema.Array(Json.SourceCraftLabel))),
});
type SourceCraftIssue = typeof SourceCraftIssueSchema.Type;

const IssuesPage = Schema.Struct({
  issues: Schema.optional(Schema.Array(SourceCraftIssueSchema)),
  next_page_token: Schema.optional(Schema.NullOr(Schema.String)),
});

const IssueCommentSchema = Schema.Struct({
  id: TrimmedNonEmptyString,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.optional(Schema.NullOr(Json.UserEmbedded)),
  created_at: IsoDateTime,
  reactions: Schema.optional(
    Schema.NullOr(
      Schema.Record(
        Schema.String,
        Schema.Struct({
          count: Schema.optional(Schema.Number),
          self_react: Schema.optional(Schema.Boolean),
        }),
      ),
    ),
  ),
});

const IssueCommentsPageSchema = Schema.Struct({
  issue_comments: Schema.optional(Schema.Array(IssueCommentSchema)),
  next_page_token: Schema.optional(Schema.NullOr(Schema.String)),
});

const LinkedPullsPage = Schema.Struct({
  pull_requests: Schema.optional(Schema.Array(Json.SourceCraftPull)),
});

const TO_SOURCECRAFT_REACTION: Record<IssueReactionContent, string> = {
  "thumbs-up": "like",
  "thumbs-down": "dislike",
  laugh: "smiling_face",
  hooray: "party_popper",
  confused: "confused_face",
  heart: "heart",
  rocket: "rocket",
  eyes: "eyes",
};

const FROM_SOURCECRAFT_REACTION: Readonly<Record<string, IssueReactionContent>> = {
  like: "thumbs-up",
  dislike: "thumbs-down",
  smiling_face: "laugh",
  party_popper: "hooray",
  confused_face: "confused",
  heart: "heart",
  rocket: "rocket",
  eyes: "eyes",
};

const sameName = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

function toIssueState(status: IssueStatusSchema): IssueState {
  switch (status.status_type.toLowerCase()) {
    case "completed":
      return { category: "closed", name: status.name, closeReason: "completed" };
    case "cancelled":
    case "canceled":
      return { category: "closed", name: status.name, closeReason: "canceled" };
    default:
      return { category: "open", name: status.name };
  }
}

function toIssueReactions(
  raw: (typeof IssueCommentSchema.Type)["reactions"],
): ReadonlyArray<IssueReaction> {
  if (!raw) return [];
  const items: Array<IssueReaction> = [];
  for (const [key, entry] of Object.entries(raw)) {
    const content = FROM_SOURCECRAFT_REACTION[key];
    const count = entry.count ?? 0;
    if (!content || count <= 0) continue;
    items.push({
      content,
      count,
      actors: [],
      viewerHasReacted: entry.self_react === true,
    });
  }
  return items;
}

function toSummary(issue: SourceCraftIssue, target: IssueScopeTarget): TrackerIssueSummary {
  const canonicalHost = SourceCraftHosts.canonicalSourceCraftHost(target.host) ?? target.host;
  const state = toIssueState(issue.status);
  const assignee = Json.toActor(issue.assignee);
  return {
    key: issue.slug,
    displayKey: `#${issue.slug}`,
    title: issue.title,
    url: `https://${canonicalHost}/${target.scope}/issues/${encodeURIComponent(issue.slug)}`,
    author: Json.toActor(issue.author),
    state,
    createdAt: issue.created_at,
    updatedAt: issue.updated_at,
    closedAt: state.category === "closed" ? issue.updated_at : null,
    assignees: assignee === null ? [] : [assignee],
    labels: (issue.labels ?? []).map((label) => ({
      name: label.name,
      color: label.color ?? null,
    })),
    commentCount: 0,
  };
}

function toLinkedPull(
  pull: Json.SourceCraftPull,
  host: string,
  fallbackScope: string,
): IssueLinkedPullRequest | null {
  const number = Json.parsePullNumber(pull.slug);
  if (number === null) return null;
  const repoPath =
    pull.repository?.organization?.slug && pull.repository.slug
      ? `${pull.repository.organization.slug}/${pull.repository.slug}`
      : fallbackScope;
  const { state, isDraft } = Json.mapPullState(pull.status);
  return {
    repository: repoPath,
    number,
    title: pull.title,
    url: `https://${host}/${repoPath}/pulls/${number}`,
    state,
    isDraft,
    closesIssue: false,
  };
}

function mapErrorReason(
  reason: SourceCraftApi.SourceCraftApiError["reason"],
): IssueTrackerError["reason"] {
  return reason === "forbidden" ? "failed" : reason;
}

export const make: Effect.Effect<IssueTrackerApi, never, SourceCraftApi.SourceCraftApi> =
  Effect.gen(function* () {
    const api = yield* SourceCraftApi.SourceCraftApi;

    const failure = (
      operation: string,
      reason: IssueTrackerError["reason"],
      detail: string,
      cause?: unknown,
    ) =>
      new IssueTrackerError({
        tracker: KIND,
        operation,
        reason,
        detail,
        ...(cause === undefined ? {} : { cause }),
      });

    const repoApiPath = (
      operation: string,
      target: { readonly host: string; readonly scope?: string },
    ): Effect.Effect<string, IssueTrackerError> => {
      if (!SourceCraftHosts.isSourceCraftHost(target.host)) {
        return Effect.fail(failure(operation, "failed", "This is not a SourceCraft host."));
      }
      if (target.scope === undefined) return Effect.succeed("");
      const repo = SourceCraftHosts.sourceCraftRepositoryPath(target.scope);
      return repo === null
        ? Effect.fail(failure(operation, "failed", "This is not a SourceCraft repository."))
        : Effect.succeed(SourceCraftHosts.sourceCraftRepoApiPath(repo));
    };

    const send = (
      operation: string,
      target: { readonly host: string; readonly scope?: string },
      request: Omit<SourceCraftApi.SourceCraftApiRequest, "operation" | "host">,
    ) =>
      repoApiPath(operation, target).pipe(
        Effect.flatMap(() =>
          api
            .request({ ...request, host: target.host, operation })
            .pipe(
              Effect.mapError((error) =>
                failure(operation, mapErrorReason(error.reason), error.detail, error),
              ),
            ),
        ),
      );

    const read = <S extends Schema.Codec<unknown, unknown, never, never>>(
      operation: string,
      target: { readonly host: string; readonly scope?: string },
      request: Omit<SourceCraftApi.SourceCraftApiRequest, "operation" | "host">,
      schema: S,
    ): Effect.Effect<S["Type"], IssueTrackerError> =>
      send(operation, target, request).pipe(
        Effect.flatMap((raw) =>
          Schema.decodeEffect(Schema.fromJsonString(schema))(raw).pipe(
            Effect.mapError((cause) =>
              failure(operation, "failed", "SourceCraft returned an unreadable response.", cause),
            ),
          ),
        ),
      );

    const readAllStatuses = Effect.fn("SourceCraftIssueTracker.readAllStatuses")(function* (
      operation: string,
      host: string,
    ) {
      const items: Array<IssueStatusSchema> = [];
      let pageToken: string | null = null;
      for (let page = 0; page < MAX_PAGES; page++) {
        const query = new URLSearchParams({ page_size: String(PAGE_SIZE) });
        if (pageToken !== null) query.set("page_token", pageToken);
        const batch: typeof IssueStatusesPage.Type = yield* read(
          operation,
          { host },
          { path: `/issue_statuses?${query}` },
          IssueStatusesPage,
        );
        const rows = batch.statuses ?? [];
        items.push(...rows);
        const next = batch.next_page_token?.trim() || null;
        if (next === null || next === pageToken || rows.length === 0) break;
        pageToken = next;
      }
      return items;
    });

    const readAllLabels = Effect.fn("SourceCraftIssueTracker.readAllLabels")(function* (
      operation: string,
      target: IssueScopeTarget,
    ) {
      const base = yield* repoApiPath(operation, target);
      const items: Array<Json.SourceCraftLabel> = [];
      let pageToken: string | null = null;
      for (let page = 0; page < MAX_PAGES; page++) {
        const query = new URLSearchParams({ page_size: String(PAGE_SIZE) });
        if (pageToken !== null) query.set("page_token", pageToken);
        const batch: typeof Json.SourceCraftLabelsPage.Type = yield* read(
          operation,
          target,
          { path: `${base}/labels?${query}` },
          Json.SourceCraftLabelsPage,
        );
        const rows = batch.items ?? batch.labels ?? [];
        items.push(...rows);
        const next = batch.next_page_token?.trim() || null;
        if (next === null || next === pageToken || rows.length === 0) break;
        pageToken = next;
      }
      return items;
    });

    const readAllContributors = Effect.fn("SourceCraftIssueTracker.readAllContributors")(function* (
      operation: string,
      target: IssueScopeTarget,
    ) {
      const base = yield* repoApiPath(operation, target);
      const items: Array<Json.UserProfile> = [];
      let pageToken: string | null = null;
      for (let page = 0; page < MAX_PAGES; page++) {
        const query = new URLSearchParams({ page_size: String(PAGE_SIZE) });
        if (pageToken !== null) query.set("page_token", pageToken);
        const batch: typeof Json.SourceCraftContributorsPage.Type = yield* read(
          operation,
          target,
          { path: `${base}/contributors?${query}` },
          Json.SourceCraftContributorsPage,
        );
        const rows = batch.contributors ?? [];
        items.push(...rows);
        const next = batch.next_page_token?.trim() || null;
        if (next === null || next === pageToken || rows.length === 0) break;
        pageToken = next;
      }
      return items;
    });

    const readCommentsPage = Effect.fn("SourceCraftIssueTracker.readCommentsPage")(function* (
      operation: string,
      target: IssueScopeTarget & { readonly key: string },
      cursor?: string,
    ) {
      const base = yield* repoApiPath(operation, target);
      const query = new URLSearchParams({ page_size: String(PAGE_SIZE) });
      if (cursor !== undefined) query.set("page_token", cursor);
      const batch = yield* read(
        operation,
        target,
        { path: `${base}/issues/${encodeURIComponent(target.key)}/comments?${query}` },
        IssueCommentsPageSchema,
      );
      const comments: Array<IssueComment> = (batch.issue_comments ?? []).map((comment) => ({
        id: comment.id,
        author: Json.toActor(comment.author),
        body: comment.body ?? "",
        createdAt: comment.created_at,
        url: null,
        reactions: toIssueReactions(comment.reactions),
      }));
      return {
        comments,
        nextCursor: batch.next_page_token?.trim() || null,
      };
    });

    return {
      kind: KIND,
      capabilities: CAPABILITIES,

      getViewer: (input) =>
        read("getViewer", { host: input.host }, { path: "/user" }, Json.UserProfile).pipe(
          Effect.map((profile) => profile.username),
        ),

      listIssues: Effect.fn("SourceCraftIssueTracker.listIssues")(function* (input) {
        if (input.involvement === "mentioned") return { items: [], nextCursor: null };
        const base = yield* repoApiPath("listIssues", input);
        const query = new URLSearchParams({
          page_size: String(Math.min(PAGE_SIZE, Math.max(20, input.limit))),
          sort_by: input.sort === "created" ? "-created_at" : "-updated_at",
        });
        if (input.cursor !== undefined) query.set("page_token", input.cursor);
        const page = yield* read(
          "listIssues",
          input,
          { path: `${base}/issues?${query}` },
          IssuesPage,
        );

        const searchText = input.query?.trim().toLowerCase() ?? "";
        const requiredLabels = input.labels ?? [];
        const assigneeFilter = input.assignee ?? null;
        const viewer = input.involvement === "all" ? null : input.viewer;

        const items = (page.issues ?? [])
          .map((issue) => ({ raw: issue, summary: toSummary(issue, input) }))
          .filter(({ raw, summary }) => {
            if (input.state !== "all" && summary.state.category !== input.state) return false;
            if (input.involvement === "authored" && viewer !== null) {
              if (!summary.author || !sameName(summary.author.login, viewer)) return false;
            }
            if (input.involvement === "assigned" && viewer !== null) {
              if (!summary.assignees.some((a) => sameName(a.login, viewer))) return false;
            }
            if (
              assigneeFilter !== null &&
              !summary.assignees.some((a) => sameName(a.login, assigneeFilter))
            ) {
              return false;
            }
            if (
              requiredLabels.length > 0 &&
              !requiredLabels.every((name) => summary.labels.some((l) => sameName(l.name, name)))
            ) {
              return false;
            }
            if (searchText.length > 0) {
              const haystack =
                `${summary.title}\n${raw.description ?? ""}\n${summary.displayKey}`.toLowerCase();
              if (!haystack.includes(searchText)) return false;
            }
            return true;
          })
          .map(({ summary }) => summary);

        const next = page.next_page_token?.trim() || null;
        return {
          items: items.slice(0, input.limit),
          nextCursor: next === input.cursor ? null : next,
        };
      }),

      getIssue: Effect.fn("SourceCraftIssueTracker.getIssue")(function* (input) {
        const base = yield* repoApiPath("getIssue", input);
        const canonicalHost = SourceCraftHosts.canonicalSourceCraftHost(input.host) ?? input.host;
        const issuePath = `${base}/issues/${encodeURIComponent(input.key)}`;

        const [issue, viewer, statuses, commentsOpt, linkedPullsOpt] = yield* Effect.all(
          [
            read("getIssue", input, { path: issuePath }, SourceCraftIssueSchema),
            read("getIssue", { host: input.host }, { path: "/user" }, Json.UserProfile).pipe(
              Effect.map((profile) => profile.username),
              Effect.orElseSucceed(() => null),
            ),
            readAllStatuses("getIssue", input.host).pipe(Effect.orElseSucceed(() => [])),
            Effect.option(readCommentsPage("getIssue", input)),
            Effect.option(
              read("getIssue", input, { path: `${issuePath}/linked_prs` }, LinkedPullsPage),
            ),
          ],
          { concurrency: 5 },
        );

        const summary = toSummary(issue, input);
        const comments = Option.isSome(commentsOpt) ? commentsOpt.value.comments : [];
        const commentsCursor = Option.isSome(commentsOpt) ? commentsOpt.value.nextCursor : null;
        const linkedPullRequests = Option.isSome(linkedPullsOpt)
          ? (linkedPullsOpt.value.pull_requests ?? [])
              .map((pull) => toLinkedPull(pull, canonicalHost, input.scope))
              .filter((item): item is IssueLinkedPullRequest => item !== null)
          : [];

        return {
          ...summary,
          commentCount: comments.length,
          body: issue.description ?? "",
          viewer,
          viewerPermissions: {
            setState: true,
            comment: true,
            edit: true,
            labels: true,
            assignees: true,
          },
          states: statuses.map(toIssueState),
          comments,
          commentsCursor,
          ...(Option.isNone(commentsOpt) ? { commentsUnavailable: true } : {}),
          events: [],
          linkedPullRequests,
        };
      }),

      getComments: Effect.fn("SourceCraftIssueTracker.getComments")(function* (input) {
        const page = yield* readCommentsPage("getComments", input, input.cursor);
        return {
          comments: page.comments,
          nextCursor: page.nextCursor,
        };
      }),

      create: Effect.fn("SourceCraftIssueTracker.create")(function* (input) {
        const base = yield* repoApiPath("create", input);
        const [labels, contributors] = yield* Effect.all(
          [
            input.labels.length > 0
              ? readAllLabels("create", input).pipe(Effect.orElseSucceed(() => []))
              : Effect.succeed([]),
            input.assignees.length > 0
              ? readAllContributors("create", input).pipe(Effect.orElseSucceed(() => []))
              : Effect.succeed([]),
          ],
          { concurrency: 2 },
        );
        const labelIds = labels
          .filter((label) => input.labels.some((name) => sameName(name, label.name)))
          .map((label) => label.id);
        const assigneeId =
          input.assignees.length > 0
            ? contributors.find((c) => sameName(c.username, input.assignees[0]!))?.id
            : undefined;

        const created = yield* read(
          "create",
          input,
          {
            method: "POST",
            path: `${base}/issues`,
            body: {
              title: input.title,
              ...(input.body.trim().length === 0 ? {} : { description: input.body }),
              ...(labelIds.length > 0 ? { label_ids: labelIds } : {}),
              ...(assigneeId ? { assignee_id: assigneeId } : {}),
            },
          },
          SourceCraftIssueSchema,
        );
        const summary = toSummary(created, input);
        return {
          key: summary.key,
          displayKey: summary.displayKey,
          url: summary.url,
        };
      }),

      comment: Effect.fn("SourceCraftIssueTracker.comment")(function* (input) {
        const base = yield* repoApiPath("comment", input);
        yield* send("comment", input, {
          method: "POST",
          path: `${base}/issues/${encodeURIComponent(input.key)}/comments`,
          body: { body: input.body },
        });
      }),

      update: Effect.fn("SourceCraftIssueTracker.update")(function* (input) {
        const base = yield* repoApiPath("update", input);
        const issuePath = `${base}/issues/${encodeURIComponent(input.key)}`;

        const body: Record<string, unknown> = {};
        if (input.title !== undefined) body.title = input.title;
        if (input.body !== undefined) body.description = input.body;
        if (input.assignees !== undefined) {
          if (input.assignees.length === 0) {
            body.assignee_id = null;
          } else {
            const contributors = yield* readAllContributors("update", input);
            const match = contributors.find((c) => sameName(c.username, input.assignees![0]!));
            if (match === undefined) {
              return yield* failure(
                "update",
                "failed",
                `SourceCraft could not find contributor "${input.assignees[0]}".`,
              );
            }
            body.assignee_id = match.id;
          }
        }
        if (Object.keys(body).length > 0) {
          yield* send("update", input, { method: "PATCH", path: issuePath, body });
        }

        if (input.labels !== undefined) {
          const allLabels = yield* readAllLabels("update", input);
          const selected = allLabels.filter((label) =>
            input.labels!.some((name) => sameName(name, label.name)),
          );
          if (selected.length !== input.labels.length) {
            return yield* failure(
              "update",
              "failed",
              "One or more requested labels were not found.",
            );
          }
          yield* send("update", input, {
            method: "PUT",
            path: `${issuePath}/labels`,
            body: { ids: selected.map((label) => label.id) },
          });
        }
      }),

      setState: Effect.fn("SourceCraftIssueTracker.setState")(function* (input) {
        const base = yield* repoApiPath("setState", input);
        const statuses = yield* readAllStatuses("setState", input.host);
        const target = statuses.find(
          (status) => sameName(status.name, input.state) || sameName(status.slug, input.state),
        );
        if (target === undefined) {
          return yield* failure(
            "setState",
            "failed",
            `SourceCraft has no issue status named "${input.state}".`,
          );
        }
        yield* send("setState", input, {
          method: "PATCH",
          path: `${base}/issues/${encodeURIComponent(input.key)}`,
          body: { status_slug: target.slug },
        });
      }),

      setReaction: Effect.fn("SourceCraftIssueTracker.setReaction")(function* (input) {
        if (input.subjectId === undefined) {
          return yield* failure(
            "setReaction",
            "failed",
            "SourceCraft supports reactions on issue comments only.",
          );
        }
        const reaction = TO_SOURCECRAFT_REACTION[input.content];
        yield* send("setReaction", input, {
          method: input.reacted ? "POST" : "DELETE",
          path: `/issue_comments/id:${encodeURIComponent(input.subjectId)}/reactions`,
          body: { reaction },
        });
      }),

      listCandidates: Effect.fn("SourceCraftIssueTracker.listCandidates")(function* (input) {
        const [labels, contributors] = yield* Effect.all(
          [
            readAllLabels("listCandidates", input).pipe(Effect.orElseSucceed(() => [])),
            readAllContributors("listCandidates", input).pipe(Effect.orElseSucceed(() => [])),
          ],
          { concurrency: 2 },
        );
        const query = input.query?.trim().toLowerCase() ?? "";
        return {
          labels: labels
            .filter((label) => query.length === 0 || label.name.toLowerCase().includes(query))
            .map((label) => ({ name: label.name, color: label.color ?? null, description: null })),
          assignees: contributors
            .filter(
              (person) =>
                query.length === 0 ||
                person.username.toLowerCase().includes(query) ||
                (person.display_name?.toLowerCase().includes(query) ?? false),
            )
            .map((person) => ({ ...Json.toProfileActor(person), id: person.id })),
          truncated: false,
        };
      }),
    };
  });
