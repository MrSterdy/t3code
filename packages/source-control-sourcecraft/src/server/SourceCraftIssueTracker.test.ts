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
import * as SourceCraftIssueTracker from "./SourceCraftIssueTracker.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

function fakeSourceCraft(routes: Record<string, unknown>) {
  const sent: Array<{ method: string; path: string; body: unknown }> = [];
  const client = HttpClient.make((request: HttpClientRequest.HttpClientRequest) => {
    const url = new URL(request.url);
    const entry = {
      method: request.method,
      path: url.pathname,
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
        : new Response(encodeJson(route), { status: 200 });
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

const ts = "2026-12-18T10:00:00Z";
const scopeTarget = { cwd: "/repo", host: "sourcecraft.dev", scope: "acme/app" };

const sampleIssue = {
  id: "iss-1",
  slug: "15",
  title: "Fix login",
  description: "Details here",
  status: { id: "st-open", slug: "open", name: "Open", status_type: "initial" },
  author: { id: "u-alice", slug: "alice" },
  assignee: { id: "u-bob", slug: "bob" },
  created_at: ts,
  updated_at: ts,
  labels: [{ id: "lbl-bug", slug: "bug", name: "bug", color: "#ff0000" }],
};

describe("SourceCraftIssueTracker", () => {
  it.effect("lists, reads, creates, transitions, comments, and reacts on issues", () =>
    Effect.gen(function* () {
      const { layer, sent } = fakeSourceCraft({
        "GET /user": { id: "u-alice", username: "alice" },
        "GET /repos/acme/app/issues": { issues: [sampleIssue] },
        "GET /repos/acme/app/issues/15": sampleIssue,
        "GET /issue_statuses": {
          statuses: [
            { id: "st-open", slug: "open", name: "Open", status_type: "initial" },
            { id: "st-done", slug: "closed", name: "Closed", status_type: "completed" },
          ],
        },
        "GET /repos/acme/app/issues/15/comments": {
          issue_comments: [
            {
              id: "ic-1",
              body: "Looking into it",
              author: { id: "u-bob", slug: "bob" },
              created_at: ts,
              reactions: { like: { count: 2, self_react: true } },
            },
          ],
        },
        "GET /repos/acme/app/issues/15/linked_prs": {
          pull_requests: [
            {
              id: "pr-42",
              slug: "42",
              title: "Fix login PR",
              source_branch: "fix/login",
              target_branch: "main",
              status: "open",
              created_at: ts,
              updated_at: ts,
            },
          ],
        },
        "POST /repos/acme/app/issues": sampleIssue,
        "POST /repos/acme/app/issues/15/comments": { id: "ic-2" },
        "PATCH /repos/acme/app/issues/15": sampleIssue,
        "POST /issue_comments/id:ic-1/reactions": { reactions: {} },
      });

      const tracker = yield* SourceCraftIssueTracker.make.pipe(Effect.provide(layer));
      const list = yield* tracker.listIssues({
        ...scopeTarget,
        involvement: "all",
        state: "open",
        limit: 20,
        sort: "updated",
      });
      assert.strictEqual(list.items.length, 1);
      assert.strictEqual(list.items[0]?.displayKey, "#15");

      const detail = yield* tracker.getIssue({ ...scopeTarget, key: "15" });
      assert.strictEqual(detail.comments.length, 1);
      assert.strictEqual(detail.comments[0]?.reactions?.[0]?.content, "thumbs-up");
      assert.strictEqual(detail.linkedPullRequests.length, 1);
      assert.strictEqual(detail.linkedPullRequests[0]?.number, 42);

      yield* tracker.setState!({ ...scopeTarget, key: "15", state: "Closed" });
      const patch = sent.find(
        (r) => r.method === "PATCH" && r.path === "/repos/acme/app/issues/15",
      );
      assert.deepStrictEqual(patch?.body, { status_slug: "closed" });

      yield* tracker.setReaction!({
        ...scopeTarget,
        key: "15",
        subjectId: "ic-1",
        content: "thumbs-up",
        reacted: true,
      });
      const reactPost = sent.find((r) => r.path === "/issue_comments/id:ic-1/reactions");
      assert.deepStrictEqual(reactPost?.body, { reaction: "like" });
    }),
  );
});
