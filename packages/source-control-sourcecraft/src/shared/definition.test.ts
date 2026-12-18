import { recognizeRemoteWith } from "@t3tools/source-control-core/shared/definition";
import { describe, expect, it } from "vite-plus/test";

import { definition, parsePullRequestUrl } from "./definition.ts";

describe("SourceCraft change request URLs", () => {
  it("parses and builds pull request URLs on sourcecraft.dev", () => {
    for (const route of ["pull", "pulls"]) {
      const url = `https://sourcecraft.dev/MyOrg/my-repo/${route}/42/files?w=1#diff`;
      expect(parsePullRequestUrl(url)).toMatchObject({
        host: "sourcecraft.dev",
        repository: "myorg/my-repo",
        number: 42,
      });
      expect(definition.isChangeRequestReference(url)).toBe(true);
    }
    expect(
      definition.changeRequestUrl({
        host: "git.sourcecraft.dev",
        repository: "myorg/my-repo",
        number: 42,
      }),
    ).toBe("https://sourcecraft.dev/myorg/my-repo/pulls/42");
  });

  it("rejects non-SourceCraft or invalid pull request URLs", () => {
    for (const url of [
      "https://github.com/team/repo/pull/7",
      "https://git.sourcecraft.dev/team/repo/pulls/7",
      "https://sourcecraft.dev.evil.test/team/repo/pulls/7",
      "https://sourcecraft.dev/team/repo/pulls/0",
      "https://sourcecraft.dev/team/repo/pulls/abc",
      "not a url",
    ]) {
      expect(parsePullRequestUrl(url), url).toBeNull();
      expect(definition.isChangeRequestReference(url), url).toBe(false);
    }
  });
});

describe("SourceCraft remotes", () => {
  it("recognizes web, HTTPS git, and SSH git hosts as canonical sourcecraft.dev", () => {
    for (const remote of [
      "https://git@git.sourcecraft.dev/org/repo.git",
      "https://sourcecraft.dev/org/repo.git",
      "ssh://ssh.sourcecraft.dev/org/repo.git",
      "ssh://ssh.sourcecraft.dev:443/org/repo.git",
      "git@ssh.sourcecraft.dev:org/repo.git",
    ]) {
      expect(recognizeRemoteWith(definition, remote), remote).toEqual({
        kind: "sourcecraft",
        name: "SourceCraft",
        baseUrl: "https://sourcecraft.dev",
      });
    }
    expect(recognizeRemoteWith(definition, "https://github.com/org/repo.git")).toBeNull();
  });
});

describe("SourceCraft issues, commits, and CLI commands", () => {
  it("parses issue and commit URLs on sourcecraft.dev", () => {
    expect(
      definition.parseIssueUrl(new URL("https://sourcecraft.dev/Acme/Web/issues/19#comment-1")),
    ).toEqual({ host: "sourcecraft.dev", scope: "acme/web", key: "19" });
    expect(
      definition.parseCommitUrl(
        new URL("https://sourcecraft.dev/Acme/Web/commit/0123456789abcdef0123456789abcdef01234567"),
      ),
    ).toMatchObject({
      host: "sourcecraft.dev",
      repository: "acme/web",
      sha: "0123456789abcdef0123456789abcdef01234567",
    });
    expect(
      definition.parseCommitUrl(
        new URL(
          "https://sourcecraft.dev/Acme/Web/commits/0123456789abcdef0123456789abcdef01234567",
        ),
      ),
    ).toMatchObject({
      host: "sourcecraft.dev",
      repository: "acme/web",
      sha: "0123456789abcdef0123456789abcdef01234567",
    });
  });

  it("recognizes checkout and close CLI commands", () => {
    expect(definition.checkoutCommand({ number: 42, headBranch: "feat/x" })).toBe(
      "src pr checkout 42",
    );
    expect(definition.checkoutCommandArgument("src pr checkout 42")).toBe("42");
    expect(definition.changeRequestCloseCommand?.test("src pr merge 42 --squash")).toBe(true);
    expect(definition.changeRequestCloseCommand?.test("src pr discard 42")).toBe(true);
    expect(definition.changeRequestCloseCommand?.test("src pr get 42")).toBe(false);
  });
});
