import {
  GitRefName,
  SourceControlProviderError,
  SourceControlProviderKind,
  TrimmedNonEmptyString,
  type ChangeRequest,
} from "@t3tools/contracts";
import { isSshRemoteUrl } from "@t3tools/shared/sourceControl";
import {
  providerAuth,
  type SourceControlApiDiscoverySpec,
} from "@t3tools/source-control-core/server/discovery";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { parsePullRequestUrl } from "../shared/definition.ts";
import * as SourceCraftApi from "./SourceCraftApi.ts";
import * as SourceCraftHosts from "./sourceCraftHosts.ts";
import * as Json from "./sourceCraftPullRequestJson.ts";

const KIND = SourceControlProviderKind.make("sourcecraft");
const isSourceCraftApiError = Schema.is(SourceCraftApi.SourceCraftApiError);
const decodeUserProfile = Schema.decodeEffect(Schema.fromJsonString(Json.UserProfile));

const RepositoryResponse = Schema.Struct({
  id: Schema.String,
  slug: TrimmedNonEmptyString,
  default_branch: Schema.optional(Schema.NullOr(GitRefName)),
  clone_url: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        https: Schema.optional(Schema.NullOr(Schema.String)),
        ssh: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  organization: Schema.optional(
    Schema.NullOr(Schema.Struct({ id: Schema.String, slug: TrimmedNonEmptyString })),
  ),
});

interface Target {
  readonly host: typeof SourceCraftHosts.SOURCECRAFT_HOST;
  readonly repository: string;
}

const isSshRemote = (remoteUrl: string | undefined) =>
  remoteUrl !== undefined && isSshRemoteUrl(remoteUrl);

function escapeQlString(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function toChangeRequestFromPull(pull: Json.SourceCraftPull, target: Target): ChangeRequest | null {
  const number = Json.parsePullNumber(pull.slug);
  if (number === null) return null;
  const { state, isDraft } = Json.mapPullState(pull.status);
  const headSha = pull.source?.sha?.trim() || undefined;
  const owner = target.repository.split("/")[0] ?? null;
  return {
    provider: KIND,
    number,
    title: pull.title,
    url: `https://${target.host}/${target.repository}/pulls/${number}`,
    baseRefName: GitRefName.make(pull.target_branch),
    headRefName: GitRefName.make(pull.source_branch),
    ...(headSha ? { headSha: TrimmedNonEmptyString.make(headSha) } : {}),
    state,
    ...(isDraft ? { isDraft: true } : {}),
    closedAt: state === "closed" ? pull.updated_at : null,
    mergedAt: state === "merged" ? pull.updated_at : null,
    updatedAt: DateTime.make(pull.updated_at),
    isCrossRepository: false,
    headRepositoryNameWithOwner: TrimmedNonEmptyString.make(target.repository),
    ...(owner ? { headRepositoryOwnerLogin: TrimmedNonEmptyString.make(owner) } : {}),
  };
}

export const makeDiscovery = Effect.gen(function* () {
  const api = yield* SourceCraftApi.SourceCraftApi;

  const probeAuth: SourceControlApiDiscoverySpec["probeAuth"] = api
    .request({
      host: SourceCraftHosts.SOURCECRAFT_HOST,
      operation: "probeAuth",
      path: "/user",
    })
    .pipe(
      Effect.flatMap(decodeUserProfile),
      Effect.map((profile) =>
        providerAuth({
          status: "authenticated",
          host: SourceCraftHosts.SOURCECRAFT_HOST,
          account: profile.username,
        }),
      ),
      Effect.catch((error) => {
        if (isSourceCraftApiError(error)) {
          if (error.reason === "unauthenticated" || error.reason === "missing-tool") {
            return Effect.succeed(
              providerAuth({
                status: "unauthenticated",
                host: SourceCraftHosts.SOURCECRAFT_HOST,
                detail: error.detail,
              }),
            );
          }
          return Effect.succeed(
            providerAuth({
              status: "unknown",
              host: SourceCraftHosts.SOURCECRAFT_HOST,
              detail: error.detail,
            }),
          );
        }
        return Effect.succeed(
          providerAuth({
            status: "unknown",
            host: SourceCraftHosts.SOURCECRAFT_HOST,
            detail: "SourceCraft authentication status could not be verified.",
          }),
        );
      }),
    );

  return {
    type: "api",
    kind: KIND,
    label: "SourceCraft",
    installHint:
      "Add a SourceCraft personal access token in Settings → Source control & issues, set SOURCECRAFT_TOKEN, or sign in with `src auth login`.",
    probeAuth,
  } satisfies SourceControlApiDiscoverySpec;
});

export const make = Effect.gen(function* () {
  const api = yield* SourceCraftApi.SourceCraftApi;
  const host = yield* SourceControlHost.SourceControlHost;
  const fileSystem = yield* FileSystem.FileSystem;

  const error = (operation: string, cwd: string, detail: string, cause?: unknown) =>
    new SourceControlProviderError({
      provider: KIND,
      operation,
      cwd,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const read = <S extends Schema.Codec<unknown, unknown, never, never>>(
    operation: string,
    cwd: string,
    request: Omit<SourceCraftApi.SourceCraftApiRequest, "operation">,
    schema: S,
  ) =>
    api.request({ ...request, operation }).pipe(
      Effect.mapError((cause) => error(operation, cwd, cause.detail, cause)),
      Effect.flatMap((raw) =>
        Schema.decodeEffect(Schema.fromJsonString(schema))(raw).pipe(
          Effect.mapError((cause) =>
            error(operation, cwd, "SourceCraft returned an unreadable response.", cause),
          ),
        ),
      ),
    );

  const resolveTarget = Effect.fn("SourceCraftSourceControlProvider.resolveTarget")(function* (
    operation: string,
    input: {
      readonly cwd: string;
      readonly context?: SourceControlProvider.SourceControlProviderContext;
      readonly repository?: string;
    },
  ) {
    const named =
      input.repository === undefined
        ? null
        : SourceCraftHosts.parseSourceCraftRemote(input.repository);
    if (named) return named;

    const readRemote = host.git
      .resolvePrimaryRemoteName(input.cwd)
      .pipe(
        Effect.flatMap((remote) => host.git.readConfigValue(input.cwd, `remote.${remote}.url`)),
      );
    const remoteUrl =
      input.context?.remoteUrl ??
      (input.repository === undefined
        ? yield* readRemote.pipe(
            Effect.mapError((cause) =>
              error(operation, input.cwd, "Could not read the SourceCraft remote.", cause),
            ),
          )
        : yield* readRemote.pipe(Effect.orElseSucceed(() => null)));
    const remote = remoteUrl ? SourceCraftHosts.parseSourceCraftRemote(remoteUrl) : null;
    if (input.repository === undefined) {
      if (remote) return remote;
      return yield* error(operation, input.cwd, "No SourceCraft repository remote was found.");
    }
    const repository = SourceCraftHosts.sourceCraftRepositoryPath(input.repository);
    if (repository !== null) {
      return {
        host: remote?.host ?? SourceCraftHosts.SOURCECRAFT_HOST,
        repository,
      } satisfies Target;
    }
    return yield* error(
      operation,
      input.cwd,
      "A SourceCraft repository is named org/repo or by its sourcecraft.dev URL.",
    );
  });

  const getPull = Effect.fn("SourceCraftSourceControlProvider.getPull")(function* (input: {
    readonly cwd: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
    readonly reference: string;
  }) {
    const match = parsePullRequestUrl(input.reference.trim());
    const urlHost = match === null ? null : SourceCraftHosts.canonicalSourceCraftHost(match.host);
    const target: Target =
      urlHost && match
        ? { host: urlHost, repository: match.repository }
        : yield* resolveTarget("getChangeRequest", input);
    const slug = match
      ? urlHost
        ? String(match.number)
        : undefined
      : /^[#!]?([1-9]\d*)$/u.exec(input.reference.trim())?.[1];
    if (slug === undefined) {
      return yield* error(
        "getChangeRequest",
        input.cwd,
        "A SourceCraft pull request is a number or a sourcecraft.dev pull request URL.",
      );
    }
    const pull = yield* read(
      "getChangeRequest",
      input.cwd,
      {
        host: target.host,
        path: `${SourceCraftHosts.sourceCraftRepoApiPath(target.repository)}/pulls/${encodeURIComponent(slug)}`,
      },
      Json.SourceCraftPull,
    );
    const mapped = toChangeRequestFromPull(pull, target);
    if (mapped === null) {
      return yield* error(
        "getChangeRequest",
        input.cwd,
        `SourceCraft pull request slug "${pull.slug}" is not a numeric pull request identifier.`,
      );
    }
    return mapped;
  });

  return SourceControlProvider.SourceControlProvider.of({
    kind: KIND,
    createsDraftChangeRequests: true,
    repositoryNameFromRemoteUrl: (url) =>
      SourceCraftHosts.parseSourceCraftRemote(url)?.repository ?? null,
    resolveRemoteWebHost: Effect.fn("SourceCraftSourceControlProvider.resolveRemoteWebHost")(
      ({ context }) =>
        Effect.succeed(SourceCraftHosts.parseSourceCraftRemote(context.remoteUrl)?.host ?? null),
    ),
    getChangeRequest: getPull,
    listChangeRequests: Effect.fn("SourceCraftSourceControlProvider.listChangeRequests")(
      function* (input) {
        const target = yield* resolveTarget("listChangeRequests", input);
        const branch = SourceControlProvider.sourceBranch(input);
        const limit = input.limit ?? 20;
        const items: Array<ChangeRequest> = [];
        let pageToken: string | null = null;
        do {
          const filters = [`source_branch="${escapeQlString(branch)}"`];
          if (input.state === "closed") filters.push("status=discarded");
          else if (input.state === "merged") filters.push("status=merged");
          const query = new URLSearchParams({
            page_size: String(Math.min(Math.max(limit, 20), 100)),
            filter: filters.join(" and "),
            sort_by: "-updated_at",
          });
          if (pageToken !== null) query.set("page_token", pageToken);
          const page: typeof Json.SourceCraftPullsPage.Type = yield* read(
            "listChangeRequests",
            input.cwd,
            {
              host: target.host,
              path: `${SourceCraftHosts.sourceCraftRepoApiPath(target.repository)}/pulls?${query}`,
            },
            Json.SourceCraftPullsPage,
          );
          const rows = page.pull_requests ?? [];
          for (const pull of rows) {
            if (pull.source_branch !== branch || items.length >= limit) continue;
            const mapped = toChangeRequestFromPull(pull, target);
            if (mapped === null) continue;
            if (input.state !== "all" && mapped.state !== input.state) continue;
            items.push(mapped);
          }
          const next = page.next_page_token?.trim() || null;
          pageToken = rows.length === 0 || next === pageToken ? null : next;
        } while (pageToken !== null && items.length < limit);
        return items;
      },
    ),
    createChangeRequest: Effect.fn("SourceCraftSourceControlProvider.createChangeRequest")(
      function* (input) {
        const target = yield* resolveTarget("createChangeRequest", {
          ...input,
          ...(input.target?.repository ? { repository: input.target.repository } : {}),
        });
        const branch = SourceControlProvider.sourceBranch(input);
        const description = yield* fileSystem
          .readFileString(input.bodyFile)
          .pipe(
            Effect.mapError((cause) =>
              error(
                "createChangeRequest",
                input.cwd,
                "Could not read the pull request description.",
                cause,
              ),
            ),
          );
        yield* read(
          "createChangeRequest",
          input.cwd,
          {
            host: target.host,
            method: "POST",
            path: `${SourceCraftHosts.sourceCraftRepoApiPath(target.repository)}/pulls`,
            body: {
              title: input.title,
              ...(description.trim().length === 0 ? {} : { description }),
              source_branch: branch,
              target_branch: input.target?.refName ?? input.baseRefName,
              publish: input.draft !== true,
            },
          },
          Json.SourceCraftPull,
        );
      },
    ),
    getRepositoryCloneUrls: Effect.fn("SourceCraftSourceControlProvider.getRepositoryCloneUrls")(
      function* (input) {
        const target = yield* resolveTarget("getRepositoryCloneUrls", input);
        const repo = yield* read(
          "getRepositoryCloneUrls",
          input.cwd,
          {
            host: target.host,
            path: SourceCraftHosts.sourceCraftRepoApiPath(target.repository),
          },
          RepositoryResponse,
        ).pipe(
          Effect.mapError((failure) => {
            const cause = failure.cause;
            if (!isSourceCraftApiError(cause) || cause.reason !== "not-found") return failure;
            return error(
              "getRepositoryCloneUrls",
              input.cwd,
              failure.detail,
              new SourceCraftApi.SourceCraftApiError({
                ...cause,
                userFacingDetail: SourceControlProvider.repositoryNotFoundDetail(target.repository),
              }),
            );
          }),
        );
        const fallback = SourceCraftHosts.sourceCraftCloneUrls(target.repository);
        return {
          nameWithOwner: target.repository,
          url: repo.clone_url?.https?.trim() || fallback.url,
          sshUrl: repo.clone_url?.ssh?.trim() || fallback.sshUrl,
        };
      },
    ),
    createRepository: Effect.fn("SourceCraftSourceControlProvider.createRepository")(
      function* (input) {
        const target = yield* resolveTarget("createRepository", input);
        const [org = "", slug = ""] = target.repository.split("/");
        const created = yield* read(
          "createRepository",
          input.cwd,
          {
            host: target.host,
            method: "POST",
            path: `/orgs/${encodeURIComponent(org)}/repos`,
            body: {
              name: slug,
              slug,
              visibility: input.visibility,
              init_settings: { default_branch: "main" },
            },
          },
          RepositoryResponse,
        );
        const fullSlug =
          created.organization?.slug && created.slug
            ? `${created.organization.slug}/${created.slug}`
            : target.repository;
        const fallback = SourceCraftHosts.sourceCraftCloneUrls(fullSlug);
        return {
          nameWithOwner: fullSlug,
          url: created.clone_url?.https?.trim() || fallback.url,
          sshUrl: created.clone_url?.ssh?.trim() || fallback.sshUrl,
        };
      },
    ),
    getDefaultBranch: Effect.fn("SourceCraftSourceControlProvider.getDefaultBranch")(
      function* (input) {
        const target = yield* resolveTarget("getDefaultBranch", input);
        const repo = yield* read(
          "getDefaultBranch",
          input.cwd,
          {
            host: target.host,
            path: SourceCraftHosts.sourceCraftRepoApiPath(target.repository),
          },
          RepositoryResponse,
        );
        return repo.default_branch ?? null;
      },
    ),
    checkoutChangeRequest: Effect.fn("SourceCraftSourceControlProvider.checkoutChangeRequest")(
      function* (input) {
        const pull = yield* getPull(input);
        const sourceRepository = pull.headRepositoryNameWithOwner;
        if (!sourceRepository) {
          return yield* error(
            "checkoutChangeRequest",
            input.cwd,
            "SourceCraft did not name the pull request's source repository.",
          );
        }
        const contextRemote = input.context
          ? SourceCraftHosts.parseSourceCraftRemote(input.context.remoteUrl)
          : null;
        const clone = SourceCraftHosts.sourceCraftCloneUrls(sourceRepository);
        const git = host.git;
        yield* Effect.gen(function* () {
          const remoteName =
            input.context && contextRemote?.repository === sourceRepository
              ? input.context.remoteName
              : yield* git.ensureRemote({
                  cwd: input.cwd,
                  preferredName: "sourcecraft",
                  url: isSshRemote(input.context?.remoteUrl) ? clone.sshUrl : clone.url,
                });
          const localBranch = pull.isCrossRepository
            ? `pr-${pull.number}/${pull.headRefName}`
            : pull.headRefName;
          const branches = yield* git.listLocalBranchNames(input.cwd);
          const remoteBranch = { cwd: input.cwd, remoteName, remoteBranch: pull.headRefName };
          if (input.force !== true && !branches.includes(localBranch)) {
            yield* git.fetchRemoteBranch({ ...remoteBranch, localBranch });
          } else {
            yield* git.fetchRemoteTrackingBranch(remoteBranch);
          }
          if (input.force === true) {
            yield* git.execute({
              operation: "SourceCraftSourceControlProvider.checkoutChangeRequest",
              cwd: input.cwd,
              args: [
                "checkout",
                "--no-track",
                "-B",
                localBranch,
                `refs/remotes/${remoteName}/${pull.headRefName}`,
                "--",
              ],
            });
          }
          yield* git.setBranchUpstream({ ...remoteBranch, branch: localBranch });
          yield* Effect.scoped(git.switchRef({ cwd: input.cwd, refName: localBranch }));
        }).pipe(
          Effect.mapError((cause) =>
            error(
              "checkoutChangeRequest",
              input.cwd,
              "Could not check out the SourceCraft pull request.",
              cause,
            ),
          ),
        );
      },
    ),
  });
});
