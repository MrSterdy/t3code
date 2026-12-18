import { SourceControlProviderKind, type PullRequestCapabilities } from "@t3tools/contracts";
import {
  PullRequestProviderError,
  tailLogLines,
  type ProviderCheckLog,
  type ProviderCheckRerun,
  type ProviderRepositoryRef,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { definition } from "../shared/definition.ts";
import * as SourceCraftApi from "./SourceCraftApi.ts";
import * as SourceCraftHosts from "./sourceCraftHosts.ts";
import * as Json from "./sourceCraftPullRequestJson.ts";

const KIND = SourceControlProviderKind.make("sourcecraft");
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const MAX_CI_RUNS = 6;
const MERGE_POLL_INTERVAL = "500 millis";
const MERGE_TIMEOUT = "30 seconds";

const CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  comment: true,
  actions: [...definition.changeRequestActions],
  mergeMethods: ["merge", "squash", "rebase"],
  updateMethods: [],
  search: true,
  stacks: false,
  stackActions: false,
  reactions: false,
  mentions: true,
  referenceSigils: [],
  labels: true,
  review: {
    inlineComment: true,
    reply: true,
    resolve: true,
    verdicts: ["approve", "request-changes", "comment"],
  },
  reviewers: { request: true, listCandidates: true, searchCandidates: false },
  edit: { changeRequest: true, comment: true },
};

const CubeLogsResponse = Schema.Struct({
  logs: Schema.optional(Schema.NullOr(Schema.String)),
  page_complete: Schema.optional(Schema.Boolean),
  done: Schema.optional(Schema.Boolean),
});

const DiffLinkResponse = Schema.Struct({
  link: Schema.String,
});

type PullRef = ProviderRepositoryRef & { readonly number: number };

const POSITION = /^(.+)~(\d+)$/u;
const parsePosition = (raw: string | undefined) => {
  const match = raw === undefined ? null : POSITION.exec(raw);
  const updated = match === null ? Number.NaN : Date.parse(match[1]!);
  return match === null || Number.isNaN(updated) ? null : { updated, number: Number(match[2]) };
};

export const make = Effect.gen(function* () {
  const api = yield* SourceCraftApi.SourceCraftApi;

  const failure = (
    operation: string,
    detail: string,
    reason: PullRequestProviderError["reason"] = "failed",
    cause?: unknown,
  ) =>
    new PullRequestProviderError({
      provider: KIND,
      operation,
      reason,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const repositoryPath = (
    operation: string,
    input: ProviderRepositoryRef,
  ): Effect.Effect<string, PullRequestProviderError> => {
    const host = SourceCraftHosts.canonicalSourceCraftHost(input.host);
    const repo = SourceCraftHosts.sourceCraftRepositoryPath(input.repository);
    return host !== null && repo !== null
      ? Effect.succeed(SourceCraftHosts.sourceCraftRepoApiPath(repo))
      : Effect.fail(
          failure(
            operation,
            `SourceCraft serves org/repo repositories on ${SourceCraftHosts.SOURCECRAFT_HOST}.`,
          ),
        );
  };

  const send = (
    operation: string,
    input: Pick<ProviderRepositoryRef, "host">,
    request: Omit<SourceCraftApi.SourceCraftApiRequest, "operation" | "host">,
  ) =>
    api.request({ ...request, host: input.host, operation }).pipe(
      Effect.mapError(
        (error) =>
          new PullRequestProviderError({
            provider: KIND,
            operation,
            reason: error.reason,
            detail: error.detail,
            cause: error,
          }),
      ),
    );

  const read = <S extends Schema.Codec<unknown, unknown, never, never>>(
    operation: string,
    input: Pick<ProviderRepositoryRef, "host">,
    request: Omit<SourceCraftApi.SourceCraftApiRequest, "operation" | "host">,
    schema: S,
  ) =>
    send(operation, input, request).pipe(
      Effect.flatMap((raw) =>
        Schema.decodeEffect(Schema.fromJsonString(schema))(raw).pipe(
          Effect.mapError((cause) =>
            failure(operation, "SourceCraft returned an unreadable response.", "failed", cause),
          ),
        ),
      ),
    );

  const pullPath = (operation: string, input: PullRef) =>
    repositoryPath(operation, input).pipe(
      Effect.map((base) => `${base}/pulls/${encodeURIComponent(String(input.number))}`),
    );

  const readPull = (operation: string, input: PullRef) =>
    pullPath(operation, input).pipe(
      Effect.flatMap((path) => read(operation, input, { path }, Json.SourceCraftPull)),
    );

  const readViewerProfile = (operation: string, host: string) =>
    read(operation, { host }, { path: "/user" }, Json.UserProfile);

  const readAllReviewers = Effect.fn("SourceCraftPullRequestProvider.readAllReviewers")(function* (
    operation: string,
    input: PullRef,
  ) {
    const path = yield* pullPath(operation, input);
    const items: Array<Json.SourceCraftReviewer> = [];
    let pageToken: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = new URLSearchParams({ page_size: String(PAGE_SIZE) });
      if (pageToken !== null) query.set("page_token", pageToken);
      const batch: typeof Json.SourceCraftReviewersPage.Type = yield* read(
        operation,
        input,
        { path: `${path}/reviewers?${query}` },
        Json.SourceCraftReviewersPage,
      );
      const rows = batch.reviewers ?? [];
      items.push(...rows);
      const next = batch.next_page_token?.trim() || null;
      if (next === null || next === pageToken || rows.length === 0) break;
      pageToken = next;
    }
    return items;
  });

  const readAllFiles = Effect.fn("SourceCraftPullRequestProvider.readAllFiles")(function* (
    operation: string,
    input: PullRef,
  ) {
    const path = yield* pullPath(operation, input);
    const items: Array<Json.SourceCraftPullFile> = [];
    let pageToken: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = new URLSearchParams({ page_size: String(PAGE_SIZE) });
      if (pageToken !== null) query.set("page_token", pageToken);
      const batch: typeof Json.SourceCraftPullFilesPage.Type = yield* read(
        operation,
        input,
        { path: `${path}/files?${query}` },
        Json.SourceCraftPullFilesPage,
      );
      const rows = batch.files ?? [];
      items.push(...rows);
      const next = batch.next_page_token?.trim() || null;
      if (next === null || next === pageToken || rows.length === 0) break;
      pageToken = next;
    }
    return items;
  });

  const readAllLabels = Effect.fn("SourceCraftPullRequestProvider.readAllLabels")(function* (
    operation: string,
    input: ProviderRepositoryRef,
  ) {
    const base = yield* repositoryPath(operation, input);
    const items: Array<Json.SourceCraftLabel> = [];
    let pageToken: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = new URLSearchParams({ page_size: String(PAGE_SIZE) });
      if (pageToken !== null) query.set("page_token", pageToken);
      const batch: typeof Json.SourceCraftLabelsPage.Type = yield* read(
        operation,
        input,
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

  const readAllContributors = Effect.fn("SourceCraftPullRequestProvider.readAllContributors")(
    function* (operation: string, input: ProviderRepositoryRef) {
      const base = yield* repositoryPath(operation, input);
      const items: Array<Json.UserProfile> = [];
      let pageToken: string | null = null;
      for (let page = 0; page < MAX_PAGES; page++) {
        const query = new URLSearchParams({ page_size: String(PAGE_SIZE) });
        if (pageToken !== null) query.set("page_token", pageToken);
        const batch: typeof Json.SourceCraftContributorsPage.Type = yield* read(
          operation,
          input,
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
    },
  );

  const readChecksForPull = Effect.fn("SourceCraftPullRequestProvider.readChecksForPull")(
    function* (operation: string, input: PullRef, pull?: Json.SourceCraftPull) {
      const path = yield* pullPath(operation, input);
      const base = yield* repositoryPath(operation, input);
      const mergeChecks = yield* read(
        operation,
        input,
        { path: `${path}/merge-checks` },
        Json.SourceCraftMergeChecks,
      ).pipe(Effect.orElseSucceed(() => null));

      const runSlugs = [
        ...new Set(
          (mergeChecks?.ci_workflows ?? [])
            .filter((wf) => !wf.disabled && wf.run_slug)
            .map((wf) => wf.run_slug!),
        ),
      ].slice(0, MAX_CI_RUNS);

      const runs = yield* Effect.forEach(
        runSlugs,
        (runSlug) =>
          read(
            operation,
            input,
            { path: `${base}/cicd/runs/${encodeURIComponent(runSlug)}` },
            Json.SourceCraftCiRun,
          ).pipe(Effect.option),
        { concurrency: 3 },
      ).pipe(
        Effect.map((results) =>
          results.flatMap((item) => (Option.isSome(item) ? [item.value] : [])),
        ),
      );

      const checks = Json.toChecks({
        host: SourceCraftHosts.canonicalSourceCraftHost(input.host) ?? input.host,
        repository: input.repository,
        mergeChecks,
        runs,
        ...(pull?.source_branch ? { branch: pull.source_branch } : {}),
        ...(pull?.source?.sha ? { headSha: pull.source.sha } : {}),
      });
      return { mergeChecks, checks, checksState: Json.checksStateOf(checks) };
    },
  );

  const isCheckFailure = (error: PullRequestProviderError) =>
    error.reason === "not-found" || error.reason === "forbidden" || error.reason === "failed";

  const mergePull = Effect.fn("SourceCraftPullRequestProvider.merge")(function* (
    input: Parameters<PullRequestProviderApi["runAction"]>[0],
  ) {
    const pull = yield* readPull("merge", input);
    if (Json.mapPullState(pull.status).state === "merged") return;
    const headSha = pull.source?.sha?.trim() || null;
    if (
      input.expectedHeadSha !== undefined &&
      headSha !== null &&
      headSha !== input.expectedHeadSha
    ) {
      return yield* failure(
        "merge",
        "The pull request head changed since it was last read. Refresh and try again.",
      );
    }
    const path = yield* pullPath("merge", input);
    const method = input.mergeMethod ?? "merge";
    const operation = yield* read(
      "merge",
      input,
      {
        method: "POST",
        path: `${path}/merge`,
        body: {
          rebase: method === "rebase",
          squash: method === "squash",
          delete_branch: false,
          force: false,
        },
      },
      Json.SourceCraftMergeOperation,
    );

    const terminal = (status: string) =>
      status === "success" || status === "failed" || status === "cancel";
    const settled = terminal(operation.status)
      ? operation
      : yield* read(
          "merge",
          input,
          { path: `/operations/merge/id:${encodeURIComponent(operation.operation_id)}` },
          Json.SourceCraftMergeOperation,
        ).pipe(
          Effect.repeat({
            until: (op) => terminal(op.status),
            schedule: Schedule.spaced(MERGE_POLL_INTERVAL),
          }),
          Effect.timeoutOption(MERGE_TIMEOUT),
          Effect.map(Option.getOrElse(() => operation)),
        );

    if (settled.status === "failed" || settled.status === "cancel") {
      return yield* failure(
        "merge",
        settled.error?.message || `SourceCraft merge operation ${settled.status}.`,
      );
    }
  });

  const provider: PullRequestProviderApi = {
    kind: KIND,
    capabilities: CAPABILITIES,
    readsPublicHostWithoutCheckout: true,
    servesHost: SourceCraftHosts.isSourceCraftHost,
    unavailableRequirement: {
      missing:
        "Add a SourceCraft Personal Access Token in Settings → Source control & issues, set SOURCECRAFT_TOKEN, or sign in with `src auth login`.",
      unauthenticated:
        "SourceCraft rejected the configured credential. Check your Personal Access Token in Settings or run `src auth login`.",
    },

    getViewer: (input) =>
      readViewerProfile("getViewer", input.host ?? SourceCraftHosts.SOURCECRAFT_HOST).pipe(
        Effect.map((profile) => profile.username),
      ),

    listChangeRequests: Effect.fn("SourceCraftPullRequestProvider.listChangeRequests")(
      function* (input) {
        const base = yield* repositoryPath("listChangeRequests", input);
        const canonicalHost = SourceCraftHosts.canonicalSourceCraftHost(input.host) ?? input.host;
        const filters: Array<string> = [];
        if (input.state === "closed") filters.push("status=discarded");
        else if (input.state === "merged") filters.push("status=merged");
        if (input.filters?.draft === "only") filters.push("status=draft");

        const limit = Math.max(1, input.limit);
        const resume = parsePosition(input.cursor?.resumeAfter);
        const collected: Array<NonNullable<ReturnType<typeof Json.toChangeRequest>>> = [];
        let pageToken: string | null = null;
        let hasMore = false;

        for (let page = 0; page < MAX_PAGES; page++) {
          const query = new URLSearchParams({
            page_size: String(Math.min(PAGE_SIZE, Math.max(limit * 2, 30))),
            sort_by: "-updated_at",
          });
          if (filters.length > 0) query.set("filter", filters.join(" and "));
          if (pageToken !== null) query.set("page_token", pageToken);

          const batch: typeof Json.SourceCraftPullsPage.Type = yield* read(
            "listChangeRequests",
            input,
            { path: `${base}/pulls?${query}` },
            Json.SourceCraftPullsPage,
          );
          const rows = batch.pull_requests ?? [];
          for (const pull of rows) {
            const mapped = Json.toChangeRequest(pull, {
              host: canonicalHost,
              repository: input.repository,
            });
            if (mapped === null) continue;
            if (input.state !== "all" && mapped.state !== input.state) continue;
            if (input.filters?.draft === "hide" && mapped.isDraft) continue;
            if (resume !== null) {
              const updated = Date.parse(mapped.updatedAt);
              if (
                updated > resume.updated ||
                (updated === resume.updated && mapped.number >= resume.number)
              ) {
                continue;
              }
            }
            collected.push(mapped);
          }

          const next = batch.next_page_token?.trim() || null;
          hasMore = next !== null && next !== pageToken && rows.length > 0;
          if (!hasMore || collected.length >= limit) break;
          pageToken = next;
        }

        const delivered = collected.slice(0, limit);
        const last = delivered.at(-1);
        return {
          ...(last === undefined ? {} : { resumeAfter: `${last.updatedAt}~${last.number}` }),
          items: delivered,
          truncated: hasMore || collected.length > limit,
          continues: true,
        };
      },
    ),

    getChangeRequestPreview: Effect.fn("SourceCraftPullRequestProvider.getChangeRequestPreview")(
      function* (input) {
        const pull = yield* readPull("getChangeRequestPreview", input);
        const canonicalHost = SourceCraftHosts.canonicalSourceCraftHost(input.host) ?? input.host;
        const mapped = Json.toChangeRequest(pull, {
          host: canonicalHost,
          repository: input.repository,
        });
        if (mapped === null) {
          return yield* failure(
            "getChangeRequestPreview",
            "SourceCraft returned a pull request with a non-numeric slug.",
          );
        }
        return mapped;
      },
    ),

    getChangeRequestSummary: Effect.fn("SourceCraftPullRequestProvider.getChangeRequestSummary")(
      function* (input) {
        const [pull, files, checkData] = yield* Effect.all(
          [
            readPull("getChangeRequestSummary", input),
            readAllFiles("getChangeRequestSummary", input).pipe(Effect.orElseSucceed(() => null)),
            readChecksForPull("getChangeRequestSummary", input).pipe(
              Effect.orElseSucceed(() => null),
            ),
          ],
          { concurrency: 3 },
        );
        const canonicalHost = SourceCraftHosts.canonicalSourceCraftHost(input.host) ?? input.host;
        const mapped = Json.toChangeRequest(pull, {
          host: canonicalHost,
          repository: input.repository,
        });
        if (mapped === null) {
          return yield* failure(
            "getChangeRequestSummary",
            "SourceCraft returned a pull request with a non-numeric slug.",
          );
        }
        const additions = files?.reduce((sum, file) => sum + (file.additions ?? 0), 0);
        const deletions = files?.reduce((sum, file) => sum + (file.deletions ?? 0), 0);
        const headSha = pull.source?.sha?.trim() || undefined;
        return {
          ...mapped,
          ...(additions === undefined ? {} : { additions }),
          ...(deletions === undefined ? {} : { deletions }),
          ...(files === null ? {} : { changedFiles: files.length }),
          ...(headSha === undefined ? {} : { headSha }),
          ...(checkData?.checksState ? { checksState: checkData.checksState } : {}),
          mergeability:
            checkData?.mergeChecks?.conflicts?.status === "failure"
              ? ("conflicting" as const)
              : checkData?.mergeChecks?.conflicts?.status === "success"
                ? ("mergeable" as const)
                : ("unknown" as const),
        };
      },
    ),

    getChangeRequestChecks: Effect.fn("SourceCraftPullRequestProvider.getChangeRequestChecks")(
      function* (input) {
        const pull = yield* readPull("getChangeRequestChecks", input);
        const { checks } = yield* readChecksForPull("getChangeRequestChecks", input, pull);
        return {
          state: Json.mapPullState(pull.status).state,
          checks,
        };
      },
    ),

    getChangeRequest: Effect.fn("SourceCraftPullRequestProvider.getChangeRequest")(
      function* (input) {
        const pull = yield* readPull("getChangeRequest", input);
        const canonicalHost = SourceCraftHosts.canonicalSourceCraftHost(input.host) ?? input.host;
        const [viewer, reviewers, files, checkData] = yield* Effect.all(
          [
            readViewerProfile("getChangeRequest", canonicalHost).pipe(
              Effect.map((profile) => profile.username),
              Effect.orElseSucceed(() => null),
            ),
            readAllReviewers("getChangeRequest", input).pipe(Effect.orElseSucceed(() => [])),
            readAllFiles("getChangeRequest", input).pipe(Effect.orElseSucceed(() => [])),
            readChecksForPull("getChangeRequest", input, pull),
          ],
          { concurrency: 4 },
        );

        const mapped = Json.toChangeRequest(
          pull,
          { host: canonicalHost, repository: input.repository },
          reviewers,
        );
        if (mapped === null) {
          return yield* failure(
            "getChangeRequest",
            "SourceCraft returned a pull request with a non-numeric slug.",
          );
        }

        const additions = files.reduce((sum, file) => sum + (file.additions ?? 0), 0);
        const deletions = files.reduce((sum, file) => sum + (file.deletions ?? 0), 0);
        const mergeability =
          checkData.mergeChecks?.conflicts?.status === "failure"
            ? ("conflicting" as const)
            : checkData.mergeChecks?.conflicts?.status === "success"
              ? ("mergeable" as const)
              : ("unknown" as const);

        return {
          ...mapped,
          headSha: pull.source?.sha?.trim() || null,
          body: pull.description ?? "",
          additions,
          deletions,
          changedFiles: files.length,
          closedAt: mapped.closedAt ?? null,
          mergedAt: mapped.mergedAt ?? null,
          mergeCommitSha: pull.merge_info?.merge_commit_hash?.trim() || null,
          mergedBy: Json.toActor(pull.merge_info?.merger),
          reviewers: reviewers.flatMap((reviewer) => {
            const actor = Json.toActor(reviewer.user);
            return actor === null ? [] : [actor];
          }),
          reviewDecision: Json.toReviewDecision(reviewers, checkData.mergeChecks),
          checks: checkData.checks,
          ...(checkData.checksState === null ? {} : { checksState: checkData.checksState }),
          mergeability,
          mergeCapabilities: {
            merge: true,
            squash: true,
            rebase: true,
          },
          viewerPermissions: Json.toViewerPermissions(pull, viewer, checkData.mergeChecks),
        };
      },
    ),

    getChangeRequestActivity: Effect.fn("SourceCraftPullRequestProvider.getChangeRequestActivity")(
      function* (input) {
        const path = yield* pullPath("getChangeRequestActivity", input);
        const canonicalHost = SourceCraftHosts.canonicalSourceCraftHost(input.host) ?? input.host;
        const [viewer, reviewers] = yield* Effect.all(
          [
            readViewerProfile("getChangeRequestActivity", canonicalHost).pipe(
              Effect.map((profile) => profile.username),
              Effect.orElseSucceed(() => null),
            ),
            readAllReviewers("getChangeRequestActivity", input).pipe(
              Effect.orElseSucceed(() => []),
            ),
          ],
          { concurrency: 2 },
        );

        const comments: Array<Json.SourceCraftPullComment> = [];
        let pageToken: string | null = null;
        let truncated = false;
        for (let page = 0; page < MAX_PAGES; page++) {
          const query = new URLSearchParams({ page_size: String(PAGE_SIZE) });
          if (pageToken !== null) query.set("page_token", pageToken);
          const batch: typeof Json.SourceCraftPullCommentsPage.Type = yield* read(
            "getChangeRequestActivity",
            input,
            { path: `${path}/comments?${query}` },
            Json.SourceCraftPullCommentsPage,
          );
          const rows = batch.comments ?? [];
          comments.push(...rows);
          const next = batch.next_page_token?.trim() || null;
          if (next === null || next === pageToken || rows.length === 0) {
            truncated = false;
            break;
          }
          pageToken = next;
          truncated = true;
        }

        return Json.toActivity({
          comments,
          reviewers,
          viewerLogin: viewer,
          commentsTruncated: truncated,
        });
      },
    ),

    getViewerPermissions: Effect.fn("SourceCraftPullRequestProvider.getViewerPermissions")(
      function* (input) {
        const canonicalHost = SourceCraftHosts.canonicalSourceCraftHost(input.host) ?? input.host;
        const [pull, viewer, mergeChecks] = yield* Effect.all(
          [
            readPull("getViewerPermissions", input),
            readViewerProfile("getViewerPermissions", canonicalHost).pipe(
              Effect.map((profile) => profile.username),
              Effect.orElseSucceed(() => null),
            ),
            pullPath("getViewerPermissions", input).pipe(
              Effect.flatMap((path) =>
                read(
                  "getViewerPermissions",
                  input,
                  { path: `${path}/merge-checks` },
                  Json.SourceCraftMergeChecks,
                ),
              ),
              Effect.orElseSucceed(() => null),
            ),
          ],
          { concurrency: 3 },
        );
        return Json.toViewerPermissions(pull, viewer, mergeChecks);
      },
    ),

    getDiff: Effect.fn("SourceCraftPullRequestProvider.getDiff")(function* (input) {
      if (input.commit !== undefined) {
        return yield* failure("getDiff", "SourceCraft per-commit PR diffs are not supported yet.");
      }
      const path = yield* pullPath("getDiff", input);
      const query = new URLSearchParams({ page_size: String(PAGE_SIZE) });
      if (input.cursor !== undefined) query.set("page_token", input.cursor);
      const batch = yield* read(
        "getDiff",
        input,
        { path: `${path}/files?${query}` },
        Json.SourceCraftPullFilesPage,
      );
      const files = (batch.files ?? []).filter(
        (file) => input.path === undefined || file.filename === input.path,
      );
      const nextCursor = batch.next_page_token?.trim() || null;
      const slice = Json.toDiff(files, nextCursor);
      if (
        slice.patch.length > 0 ||
        files.length === 0 ||
        input.cursor !== undefined ||
        input.path !== undefined
      ) {
        return slice;
      }
      // Fallback to presigned full diff URL if `/files` omitted inline patches.
      const link = yield* read("getDiff", input, { path: `${path}/diff` }, DiffLinkResponse).pipe(
        Effect.option,
      );
      if (Option.isNone(link)) return slice;
      const rawPatch = yield* api
        .fetchPresignedText({ host: input.host, operation: "getDiff", url: link.value.link })
        .pipe(Effect.orElseSucceed(() => ""));
      return rawPatch.length > 0 ? { patch: rawPatch, truncated: false, nextCursor: null } : slice;
    }),

    getDiffFilePaths: Effect.fn("SourceCraftPullRequestProvider.getDiffFilePaths")(
      function* (input) {
        if (input.commit !== undefined) {
          return yield* failure(
            "getDiffFilePaths",
            "SourceCraft per-commit PR diffs are not supported yet.",
          );
        }
        const path = yield* pullPath("getDiffFilePaths", input);
        const query = new URLSearchParams({ page_size: String(PAGE_SIZE) });
        if (input.cursor !== undefined) query.set("page_token", input.cursor);
        const batch = yield* read(
          "getDiffFilePaths",
          input,
          { path: `${path}/files?${query}` },
          Json.SourceCraftPullFilesPage,
        );
        return {
          files: (batch.files ?? []).map((file) => ({
            oldPath: file.previous_filename || file.filename,
            newPath: file.filename,
          })),
          nextCursor: batch.next_page_token?.trim() || null,
        };
      },
    ),

    getCheckLogs: Effect.fn("SourceCraftPullRequestProvider.getCheckLogs")(function* (input) {
      const base = yield* repositoryPath("getCheckLogs", input);
      return yield* Effect.forEach(
        input.checks,
        (check): Effect.Effect<ProviderCheckLog, PullRequestProviderError> => {
          const decoded = Json.decodeCheckNativeId(check.nativeId);
          if (!decoded?.taskSlug || !decoded.cubeSlug) {
            return Effect.succeed({
              ...check,
              log: null,
              truncated: false,
              detail:
                "SourceCraft exposes logs per CI cube. Open the workflow run URL for summary details.",
            });
          }
          const logPath = `${base}/cicd/logs/${encodeURIComponent(decoded.runSlug)}/${encodeURIComponent(decoded.workflowSlug)}/${encodeURIComponent(decoded.taskSlug)}/${encodeURIComponent(decoded.cubeSlug)}`;
          return read("getCheckLogs", input, { path: logPath }, CubeLogsResponse).pipe(
            Effect.map((result) => {
              const tail = tailLogLines(result.logs ?? "", input.tailLines);
              return {
                ...check,
                log: tail.log,
                truncated: tail.truncated || result.done === false,
                detail: null,
              };
            }),
            Effect.catchIf(isCheckFailure, (error) =>
              Effect.succeed({ ...check, log: null, truncated: false, detail: error.detail }),
            ),
          );
        },
        { concurrency: 4 },
      );
    }),

    rerunChecks: Effect.fn("SourceCraftPullRequestProvider.rerunChecks")(function* (input) {
      const base = yield* repositoryPath("rerunChecks", input);
      const workflowGroups = new Map<
        string,
        { readonly workflowSlug: string; readonly branch?: string; readonly headSha?: string }
      >();
      const located = input.checks.map((check) => {
        const decoded = Json.decodeCheckNativeId(check.nativeId);
        if (decoded && (decoded.branch || decoded.headSha)) {
          const key = `${decoded.workflowSlug}\0${decoded.branch ?? ""}\0${decoded.headSha ?? ""}`;
          workflowGroups.set(key, {
            workflowSlug: decoded.workflowSlug,
            ...(decoded.branch ? { branch: decoded.branch } : {}),
            ...(decoded.headSha ? { headSha: decoded.headSha } : {}),
          });
          return { check, key };
        }
        return { check, key: null };
      });

      const outcomes = new Map<string, string | null>();
      yield* Effect.forEach(
        workflowGroups.entries(),
        ([key, group]) =>
          send("rerunChecks", input, {
            method: "POST",
            path: `${base}/cicd/runs`,
            body: {
              head: {
                ...(group.branch ? { branch: group.branch } : {}),
                ...(group.headSha ? { commit: group.headSha } : {}),
              },
              workflows: [{ name: group.workflowSlug }],
            },
          }).pipe(
            Effect.as<string | null>(null),
            Effect.catchIf(isCheckFailure, (error) => Effect.succeed(error.detail)),
            Effect.map((detail) => outcomes.set(key, detail)),
          ),
        { concurrency: 2, discard: true },
      );

      return located.map(({ check, key }): ProviderCheckRerun => {
        if (key === null) {
          return {
            name: check.name,
            rerun: false,
            detail: "SourceCraft cannot re-run this check without its workflow and head metadata.",
          };
        }
        const detail = outcomes.get(key) ?? null;
        return { name: check.name, rerun: detail === null, detail };
      });
    }),

    runAction: Effect.fn("SourceCraftPullRequestProvider.runAction")(function* (input) {
      switch (input.action) {
        case "merge":
          return yield* mergePull(input);
        case "ready":
        case "draft":
        case "close":
        case "reopen": {
          const endpoint =
            input.action === "ready"
              ? "publish"
              : input.action === "close"
                ? "discard"
                : input.action;
          const path = yield* pullPath(input.action, input);
          const pull = yield* read(
            input.action,
            input,
            { method: "POST", path: `${path}/${endpoint}` },
            Json.SourceCraftPull,
          );
          const canonicalHost = SourceCraftHosts.canonicalSourceCraftHost(input.host) ?? input.host;
          const mapped = Json.toChangeRequest(pull, {
            host: canonicalHost,
            repository: input.repository,
          });
          if (mapped === null) return;
          const {
            additions: _additions,
            deletions: _deletions,
            mergeability: _mergeability,
            ...summary
          } = mapped;
          return {
            ...summary,
            ...(pull.source?.sha ? { headSha: pull.source.sha } : {}),
          };
        }
        default:
          return yield* failure(input.action, `SourceCraft cannot ${input.action} from T3 Code.`);
      }
    }),

    updateChangeRequest: Effect.fn("SourceCraftPullRequestProvider.updateChangeRequest")(
      function* (input) {
        const path = yield* pullPath("updateChangeRequest", input);
        yield* send("updateChangeRequest", input, {
          method: "PATCH",
          path,
          body: {
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.body === undefined ? {} : { description: input.body }),
          },
        });
      },
    ),

    comment: Effect.fn("SourceCraftPullRequestProvider.comment")(function* (input) {
      const path = yield* pullPath("comment", input);
      yield* send("comment", input, {
        method: "POST",
        path: `${path}/comments`,
        body: { body: input.body, publish: true },
      });
    }),

    updateComment: Effect.fn("SourceCraftPullRequestProvider.updateComment")(function* (input) {
      yield* send("updateComment", input, {
        method: "PATCH",
        path: `/pull_comments/id:${encodeURIComponent(input.commentId)}`,
        body: { body: input.body },
      });
    }),

    submitReview: Effect.fn("SourceCraftPullRequestProvider.submitReview")(function* (input) {
      const path = yield* pullPath("submitReview", input);
      if (input.expectedHeadSha !== undefined) {
        const pull = yield* readPull("submitReview", input);
        const headSha = pull.source?.sha?.trim() || null;
        if (headSha !== null && headSha !== input.expectedHeadSha) {
          return yield* failure(
            "submitReview",
            "The pull request head changed since it was last read. Refresh and try again.",
          );
        }
      }

      yield* Effect.forEach(
        input.comments,
        (draft) => {
          const toLine =
            draft.position.kind === "deleted" ? draft.position.oldLine : draft.position.newLine;
          const fromLine =
            draft.startPosition === undefined
              ? toLine
              : draft.startPosition.kind === "deleted"
                ? draft.startPosition.oldLine
                : draft.startPosition.newLine;
          const side = draft.position.kind === "deleted" ? "target" : "source";
          return send("submitReview", input, {
            method: "POST",
            path: `${path}/comments`,
            body: {
              body: draft.body,
              publish: true,
              need_resolution: input.verdict === "request-changes",
              anchor: {
                path: draft.path,
                position: {
                  from: Math.min(fromLine, toLine),
                  to: Math.max(fromLine, toLine),
                  side,
                },
              },
            },
          });
        },
        { concurrency: 4, discard: true },
      );

      if (input.body.trim().length > 0) {
        yield* send("submitReview", input, {
          method: "POST",
          path: `${path}/comments`,
          body: { body: input.body, publish: true },
        });
      }

      if (input.verdict === "approve" || input.verdict === "request-changes") {
        yield* send("submitReview", input, {
          method: "POST",
          path: `${path}/decision`,
          body: {
            review_decision: input.verdict === "approve" ? "approve" : "block",
          },
        });
      }
    }),

    listReviewerCandidates: Effect.fn("SourceCraftPullRequestProvider.listReviewerCandidates")(
      function* (input) {
        const [pull, contributors, reviewers] = yield* Effect.all(
          [
            readPull("listReviewerCandidates", input),
            readAllContributors("listReviewerCandidates", input).pipe(
              Effect.orElseSucceed(() => []),
            ),
            readAllReviewers("listReviewerCandidates", input).pipe(Effect.orElseSucceed(() => [])),
          ],
          { concurrency: 3 },
        );
        const query = input.query?.trim().toLowerCase() ?? "";
        const all = Json.toReviewerCandidates({
          contributors,
          reviewers,
          authorId: pull.author?.id ?? null,
        });
        const filtered =
          query.length === 0
            ? all
            : all.filter(
                (candidate) =>
                  candidate.login.toLowerCase().includes(query) ||
                  (candidate.name?.toLowerCase().includes(query) ?? false),
              );
        return { candidates: filtered, truncated: false };
      },
    ),

    setReviewerRequest: Effect.fn("SourceCraftPullRequestProvider.setReviewerRequest")(
      function* (input) {
        if (input.reviewers.length === 0) return;
        const path = yield* pullPath("setReviewerRequest", input);
        yield* send("setReviewerRequest", input, {
          method: "POST",
          path: `${path}/reviewers`,
          body: {
            reviewers_delta: input.reviewers.map((reviewer) => ({
              action: input.requested ? "add" : "remove",
              user_id: reviewer.id,
            })),
          },
        });
      },
    ),

    listLabelCandidates: Effect.fn("SourceCraftPullRequestProvider.listLabelCandidates")(
      function* (input) {
        const [labels, pull] = yield* Effect.all(
          [readAllLabels("listLabelCandidates", input), readPull("listLabelCandidates", input)],
          { concurrency: 2 },
        );
        const appliedIds = new Set((pull.labels ?? []).map((label) => label.id));
        const appliedNames = new Set((pull.labels ?? []).map((label) => label.name.toLowerCase()));
        return {
          candidates: labels.map((label) => ({
            name: label.name,
            color: label.color ?? null,
            description: null,
            isApplied: appliedIds.has(label.id) || appliedNames.has(label.name.toLowerCase()),
          })),
          truncated: false,
        };
      },
    ),

    listRepositoryLabels: Effect.fn("SourceCraftPullRequestProvider.listRepositoryLabels")(
      function* (input) {
        const labels = yield* readAllLabels("listRepositoryLabels", input);
        const query = input.query?.trim().toLowerCase() ?? "";
        return {
          items: labels
            .filter((label) => query.length === 0 || label.name.toLowerCase().includes(query))
            .map((label) => ({ name: label.name, color: label.color ?? null })),
          truncated: false,
        };
      },
    ),

    searchRepositoryAuthors: Effect.fn("SourceCraftPullRequestProvider.searchRepositoryAuthors")(
      function* (input) {
        const contributors = yield* readAllContributors("searchRepositoryAuthors", input);
        const query = input.query?.trim().toLowerCase() ?? "";
        return {
          items: contributors
            .filter(
              (person) =>
                query.length === 0 ||
                person.username.toLowerCase().includes(query) ||
                (person.display_name?.toLowerCase().includes(query) ?? false),
            )
            .map(Json.toProfileActor),
          truncated: false,
        };
      },
    ),

    setLabels: Effect.fn("SourceCraftPullRequestProvider.setLabels")(function* (input) {
      if (input.labels.length === 0) return;
      const allLabels = yield* readAllLabels("setLabels", input);
      const selected = allLabels.filter((label) =>
        input.labels.some((name) => name.toLowerCase() === label.name.toLowerCase()),
      );
      if (selected.length !== input.labels.length) {
        return yield* failure("setLabels", "One or more requested labels could not be found.");
      }
      const path = yield* pullPath("setLabels", input);
      yield* send("setLabels", input, {
        method: input.applied ? "POST" : "DELETE",
        path: `${path}/labels`,
        body: { ids: selected.map((label) => label.id) },
      });
    }),

    replyToThread: Effect.fn("SourceCraftPullRequestProvider.replyToThread")(function* (input) {
      const path = yield* pullPath("replyToThread", input);
      yield* send("replyToThread", input, {
        method: "POST",
        path: `${path}/comments`,
        body: {
          parent_id: input.threadId,
          body: input.body,
          publish: true,
        },
      });
    }),

    setReaction: () =>
      Effect.fail(
        failure(
          "setReaction",
          "SourceCraft REST API does not support pull request comment reactions yet.",
        ),
      ),

    setThreadResolution: Effect.fn("SourceCraftPullRequestProvider.setThreadResolution")(
      function* (input) {
        yield* send("setThreadResolution", input, {
          method: "PATCH",
          path: `/pull_comments/id:${encodeURIComponent(input.threadId)}`,
          body: {
            resolution_state: input.resolved ? "resolved" : "awaiting_resolution",
          },
        });
      },
    ),
  };

  return provider;
});
