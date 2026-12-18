import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as SourceCraftApi from "./SourceCraftApi.ts";
import * as SourceCraftCredentials from "./SourceCraftCredentials.ts";
import * as SourceCraftPullRequestProvider from "./SourceCraftPullRequestProvider.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

interface SentRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: unknown;
}

function fakeSourceCraft(routes: Record<string, unknown | ((request: SentRequest) => unknown)>) {
  const sent: Array<SentRequest> = [];
  const client = HttpClient.make((request: HttpClientRequest.HttpClientRequest) => {
    const url = new URL(request.url);
    assert.strictEqual(url.origin, "https://api.sourcecraft.tech");
    assert.strictEqual(request.headers.authorization, "Bearer sc-pat-token");
    const entry: SentRequest = {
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
          : new Response(encodeJson(typeof route === "function" ? route(entry) : route), {
              status: 200,
            });
    return Effect.succeed(HttpClientResponse.fromWeb(request, response));
  });

  const layer = SourceCraftApi.layer.pipe(
    Layer.provide(SourceCraftCredentials.layer),
    Layer.provide(TestSourceControlHost.layer()),
    Layer.provide(Layer.succeed(HostProcess.Environment, { SOURCECRAFT_TOKEN: "sc-pat-token" })),
    Layer.provide(Layer.succeed(HostProcess.WorkingDirectory, "/server")),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
  );
  return { layer, sent };
}

const target = { cwd: "/repo", host: "sourcecraft.dev", repository: "acme/app", number: 42 };
const ts = "2026-12-18T10:00:00Z";
const headSha = "0123456789abcdef0123456789abcdef01234567";

const samplePull = {
  id: "pr-uuid-42",
  slug: "42",
  title: "Add SourceCraft support",
  description: "Full integration",
  author: { id: "u-alice", slug: "alice" },
  source_branch: "feat/sourcecraft",
  target_branch: "main",
  source: { label: "feat/sourcecraft", ref: "feat/sourcecraft", sha: headSha },
  target: { label: "main", ref: "main", sha: "fedcba9876543210fedcba9876543210fedcba98" },
  status: "open",
  created_at: ts,
  updated_at: ts,
  labels: [{ id: "lbl-1", slug: "feature", name: "feature", color: "#ff3333" }],
};

describe("SourceCraftPullRequestProvider", () => {
  it.effect("reads PR detail with checks, reviewers, and diff totals", () =>
    Effect.gen(function* () {
      const { layer } = fakeSourceCraft({
        "GET /repos/acme/app/pulls/42": samplePull,
        "GET /user": { id: "u-bob", username: "bob", display_name: "Bob" },
        "GET /repos/acme/app/pulls/42/reviewers": {
          reviewers: [
            { user: { id: "u-bob", slug: "bob" }, review_decision: "approve", updated_at: ts },
          ],
        },
        "GET /repos/acme/app/pulls/42/files": {
          files: [
            {
              filename: "src/index.ts",
              status: "modified",
              additions: "12",
              deletions: "3",
              patch: "@@ -1,3 +1,5 @@\n-old\n+new\n",
            },
          ],
        },
        "GET /repos/acme/app/pulls/42/merge-checks": {
          code_review: { status: "success", total_approves: 1, need_approves: 1 },
          conflicts: { status: "success", conflicts: [] },
          ci_workflows: [{ status: "success", run_slug: "run-1", workflow_slug: "ci" }],
        },
        "GET /repos/acme/app/cicd/runs/run-1": {
          slug: "run-1",
          status: "success",
          workflows: [
            {
              slug: "ci",
              status: "success",
              tasks: [
                {
                  slug: "test",
                  status: "success",
                  cubes: [{ slug: "unit", status: "success" }],
                },
              ],
            },
          ],
        },
        "GET /repos/acme/app/cicd/logs/run-1/ci/test/unit": {
          logs: "line 1\nline 2\nAll tests passed\n",
          done: true,
        },
      });

      const provider = yield* SourceCraftPullRequestProvider.make.pipe(Effect.provide(layer));
      const detail = yield* provider.getChangeRequest(target);

      assert.strictEqual(detail.number, 42);
      assert.strictEqual(detail.state, "open");
      assert.strictEqual(detail.additions, 12);
      assert.strictEqual(detail.deletions, 3);
      assert.strictEqual(detail.changedFiles, 1);
      assert.strictEqual(detail.mergeability, "mergeable");
      assert.strictEqual(detail.checksState, "passing");
      assert.strictEqual(detail.checks.length, 1);
      assert.strictEqual(detail.checks[0]?.name, "ci / test / unit");

      const logs = yield* provider.getCheckLogs!({
        ...target,
        checks: detail.checks,
        tailLines: 2,
      });
      assert.strictEqual(logs[0]?.log, "line 2\nAll tests passed");
    }),
  );

  it.effect("submits inline review comments and review decision, and merges asynchronously", () =>
    Effect.gen(function* () {
      let mergePolls = 0;
      const { layer, sent } = fakeSourceCraft({
        "GET /repos/acme/app/pulls/42": samplePull,
        "POST /repos/acme/app/pulls/42/comments": { id: "c-1" },
        "POST /repos/acme/app/pulls/42/decision": { created_decision: "approve" },
        "POST /repos/acme/app/pulls/42/merge": {
          operation_id: "op-99",
          status: "scheduled",
        },
        "GET /operations/merge/id:op-99": () => {
          mergePolls += 1;
          return { operation_id: "op-99", status: mergePolls >= 1 ? "success" : "in_progress" };
        },
      });

      const provider = yield* SourceCraftPullRequestProvider.make.pipe(Effect.provide(layer));
      yield* provider.submitReview({
        ...target,
        verdict: "approve",
        body: "Looks great!",
        expectedHeadSha: headSha,
        comments: [
          {
            path: "src/index.ts",
            position: { kind: "added", newLine: 10 },
            body: "Nice!",
          },
        ],
      });

      const commentPosts = sent.filter((r) => r.method === "POST" && r.path.endsWith("/comments"));
      assert.strictEqual(commentPosts.length, 2);
      const decisionPost = sent.find((r) => r.path.endsWith("/decision"));
      assert.deepStrictEqual(decisionPost?.body, { review_decision: "approve" });

      yield* provider.runAction({
        ...target,
        action: "merge",
        mergeMethod: "squash",
        expectedHeadSha: headSha,
      });
      const mergePost = sent.find((r) => r.path.endsWith("/merge"));
      assert.deepStrictEqual(mergePost?.body, {
        rebase: false,
        squash: true,
        delete_branch: false,
        force: false,
      });
      assert.strictEqual(mergePolls, 1);
    }),
  );

  it.effect("groups inline comments into review threads and toggles thread resolution", () =>
    Effect.gen(function* () {
      const { layer, sent } = fakeSourceCraft({
        "GET /user": { id: "u-alice", username: "alice" },
        "GET /repos/acme/app/pulls/42/reviewers": { reviewers: [] },
        "GET /repos/acme/app/pulls/42/comments": {
          comments: [
            {
              id: "c-root",
              body: "Check null",
              author: { id: "u-bob", slug: "bob" },
              created_at: "2026-12-18T10:00:00Z",
              is_resolved: false,
              resolution_state: "awaiting_resolution",
              anchor: { path: "src/index.ts", position: { from: 5, to: 5, side: "source" } },
            },
            {
              id: "c-reply",
              parent_id: "c-root",
              body: "Fixed!",
              author: { id: "u-alice", slug: "alice" },
              created_at: "2026-12-18T10:05:00Z",
            },
          ],
        },
        "PATCH /pull_comments/id:c-root": { id: "c-root", resolution_state: "resolved" },
      });

      const provider = yield* SourceCraftPullRequestProvider.make.pipe(Effect.provide(layer));
      const activity = yield* provider.getChangeRequestActivity(target);
      assert.strictEqual(activity.reviewThreads.length, 1);
      assert.strictEqual(activity.reviewThreads[0]?.comments.length, 2);
      assert.strictEqual(activity.reviewThreads[0]?.isResolved, false);

      yield* provider.setThreadResolution({ ...target, threadId: "c-root", resolved: true });
      const patch = sent.find((r) => r.method === "PATCH");
      assert.strictEqual(patch?.path, "/pull_comments/id:c-root");
      assert.deepStrictEqual(patch?.body, { resolution_state: "resolved" });
    }),
  );
});
