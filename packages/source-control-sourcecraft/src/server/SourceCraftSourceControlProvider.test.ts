import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as SourceCraftApi from "./SourceCraftApi.ts";
import * as SourceCraftCredentials from "./SourceCraftCredentials.ts";
import * as SourceCraftSourceControlProvider from "./SourceCraftSourceControlProvider.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

function fakeSourceCraft(
  routes: Record<string, unknown>,
  options: { readonly bodyText?: string; readonly env?: NodeJS.ProcessEnv } = {},
) {
  const sent: Array<{ method: string; path: string; query: URLSearchParams; body: unknown }> = [];
  const client = HttpClient.make((request: HttpClientRequest.HttpClientRequest) => {
    const url = new URL(request.url);
    const entry = {
      method: request.method,
      path: url.pathname,
      query: url.searchParams,
      body:
        request.body._tag === "Uint8Array"
          ? decodeJson(new TextDecoder().decode(request.body.body))
          : undefined,
    };
    sent.push(entry);
    const route = routes[`${entry.method} ${entry.path}`];
    const response =
      route === undefined
        ? new Response(encodeJson({ message: "not found" }), { status: 404 })
        : route instanceof Response
          ? route
          : new Response(encodeJson(route), { status: 200 });
    return Effect.succeed(HttpClientResponse.fromWeb(request, response));
  });

  const testFs = FileSystem.makeNoop({
    readFileString: () => Effect.succeed(options.bodyText ?? "PR body"),
  });

  const hostLayer = TestSourceControlHost.layer({
    git: {
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      readConfigValue: () => Effect.succeed("ssh://ssh.sourcecraft.dev/acme/app.git"),
    },
  });

  const layer = SourceCraftApi.layer.pipe(
    Layer.provideMerge(SourceCraftCredentials.layer),
    Layer.provideMerge(hostLayer),
    Layer.provide(
      Layer.succeed(HostProcess.Environment, options.env ?? { SOURCECRAFT_TOKEN: "sc-pat-token" }),
    ),
    Layer.provide(Layer.succeed(HostProcess.WorkingDirectory, "/server")),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, testFs)),
  );
  return { layer, sent };
}

const ts = "2026-12-18T10:00:00Z";
const pull = {
  id: "pr-7",
  slug: "7",
  title: "Add feature",
  description: "PR body",
  author: { id: "u-alice", slug: "alice" },
  source_branch: "feat/demo",
  target_branch: "main",
  source: { label: "feat/demo", ref: "feat/demo", sha: "0123456789abcdef0123456789abcdef01234567" },
  status: "open",
  created_at: ts,
  updated_at: ts,
};

describe("SourceCraftSourceControlProvider", () => {
  it.effect("probes auth via GET /user", () =>
    Effect.gen(function* () {
      const { layer } = fakeSourceCraft({
        "GET /user": { id: "u-alice", username: "alice" },
      });
      const discovery = yield* SourceCraftSourceControlProvider.makeDiscovery.pipe(
        Effect.provide(layer),
      );
      const auth = yield* discovery.probeAuth;
      assert.strictEqual(auth.status, "authenticated");
      assert.deepStrictEqual(auth.account, Option.some("alice"));
      assert.deepStrictEqual(auth.host, Option.some("sourcecraft.dev"));
    }),
  );

  it.effect("resolves clone URLs, default branch, creates repo and PR", () =>
    Effect.gen(function* () {
      const { layer, sent } = fakeSourceCraft({
        "GET /repos/acme/app": {
          id: "repo-1",
          slug: "app",
          default_branch: "main",
          clone_url: {
            https: "https://git.sourcecraft.dev/acme/app.git",
            ssh: "ssh://ssh.sourcecraft.dev/acme/app.git",
          },
          organization: { id: "org-1", slug: "acme" },
        },
        "POST /orgs/acme/repos": {
          id: "repo-2",
          slug: "new-app",
          organization: { id: "org-1", slug: "acme" },
        },
        "GET /repos/acme/app/pulls/7": pull,
        "GET /repos/acme/app/pulls": { pull_requests: [pull] },
        "POST /repos/acme/app/pulls": pull,
      });

      const provider = yield* SourceCraftSourceControlProvider.make.pipe(Effect.provide(layer));

      const urls = yield* provider.getRepositoryCloneUrls({
        cwd: "/repo",
        repository: "acme/app",
      });
      assert.strictEqual(urls.sshUrl, "ssh://ssh.sourcecraft.dev/acme/app.git");

      const defaultBranch = yield* provider.getDefaultBranch({ cwd: "/repo" });
      assert.strictEqual(defaultBranch, "main");

      const created = yield* provider.createRepository({
        cwd: "/repo",
        repository: "acme/new-app",
        visibility: "private",
      });
      assert.strictEqual(created.nameWithOwner, "acme/new-app");

      const listed = yield* provider.listChangeRequests({
        cwd: "/repo",
        headSelector: "feat/demo",
        state: "open",
      });
      assert.strictEqual(listed.length, 1);
      assert.strictEqual(listed[0]?.number, 7);

      yield* provider.createChangeRequest({
        cwd: "/repo",
        baseRefName: "main",
        headSelector: "feat/demo",
        title: "Add feature",
        bodyFile: "/tmp/body.md",
        draft: true,
      });
      const createPost = sent.find(
        (r) => r.method === "POST" && r.path === "/repos/acme/app/pulls",
      );
      assert.deepStrictEqual(createPost?.body, {
        title: "Add feature",
        description: "PR body",
        source_branch: "feat/demo",
        target_branch: "main",
        publish: false,
      });
    }),
  );
});
