import { describe, expect, it } from "vite-plus/test";

import {
  canonicalSourceCraftHost,
  parseSourceCraftRemote,
  sourceCraftCloneUrls,
  sourceCraftRepoApiPath,
} from "./sourceCraftHosts.ts";

describe("sourceCraftHosts", () => {
  it("canonicalizes split web/git/ssh hosts to sourcecraft.dev", () => {
    expect(canonicalSourceCraftHost("sourcecraft.dev")).toBe("sourcecraft.dev");
    expect(canonicalSourceCraftHost("git.sourcecraft.dev")).toBe("sourcecraft.dev");
    expect(canonicalSourceCraftHost("ssh.sourcecraft.dev")).toBe("sourcecraft.dev");
    expect(canonicalSourceCraftHost("ssh.sourcecraft.dev:443")).toBe("sourcecraft.dev");
    expect(canonicalSourceCraftHost("github.com")).toBeNull();
  });

  it("parses HTTPS, SSH, port-443 SSH, and SCP remote URLs", () => {
    for (const remote of [
      "https://git@git.sourcecraft.dev/acme/service.git",
      "https://anyname:secret@git.sourcecraft.dev/acme/service.git",
      "https://sourcecraft.dev/acme/service",
      "ssh://ssh.sourcecraft.dev/acme/service.git",
      "ssh://ssh.sourcecraft.dev:443/acme/service.git",
      "git@ssh.sourcecraft.dev:acme/service.git",
    ]) {
      expect(parseSourceCraftRemote(remote), remote).toEqual({
        host: "sourcecraft.dev",
        repository: "acme/service",
      });
    }
    expect(parseSourceCraftRemote("https://github.com/acme/service.git")).toBeNull();
  });

  it("builds standard clone URLs and API paths", () => {
    expect(sourceCraftCloneUrls("acme/service")).toEqual({
      nameWithOwner: "acme/service",
      url: "https://git.sourcecraft.dev/acme/service.git",
      sshUrl: "ssh://ssh.sourcecraft.dev/acme/service.git",
    });
    expect(sourceCraftRepoApiPath("acme/service")).toBe("/repos/acme/service");
  });
});
