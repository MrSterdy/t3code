import { decodeSourceCraftPath, SOURCECRAFT_WEB_HOST } from "../shared/definition.ts";

export const SOURCECRAFT_HOST = SOURCECRAFT_WEB_HOST;
export const SOURCECRAFT_GIT_HTTPS_HOST = "git.sourcecraft.dev";
export const SOURCECRAFT_GIT_SSH_HOST = "ssh.sourcecraft.dev";
export const SOURCECRAFT_API_ORIGIN = "https://api.sourcecraft.tech";

const KNOWN_HOSTS = new Set([
  SOURCECRAFT_HOST,
  SOURCECRAFT_GIT_HTTPS_HOST,
  SOURCECRAFT_GIT_SSH_HOST,
]);

export function canonicalSourceCraftHost(host: string): typeof SOURCECRAFT_HOST | null {
  const normalized = host.trim().toLowerCase().replace(/:\d+$/u, "");
  return KNOWN_HOSTS.has(normalized) ? SOURCECRAFT_HOST : null;
}

export function isSourceCraftHost(host: string): boolean {
  return canonicalSourceCraftHost(host) !== null;
}

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const REMOTE_PATTERNS = [
  /^https?:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/iu,
  /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/iu,
  /^(?:[^@/:]+@)?([^/:]+):\/?(.+)$/u,
];

export function sourceCraftRepositoryPath(path: string): string | null {
  const repository = path
    .trim()
    .replace(/\/+$/u, "")
    .replace(/\.git$/u, "");
  return REPOSITORY.test(repository) ? repository : null;
}

export function parseSourceCraftRemote(
  url: string,
): { readonly host: typeof SOURCECRAFT_HOST; readonly repository: string } | null {
  for (const [index, pattern] of REMOTE_PATTERNS.entries()) {
    const match = pattern.exec(url.trim());
    if (!match?.[1] || !match[2]) continue;
    const host = canonicalSourceCraftHost(match[1]);
    const path = index === 0 ? decodeSourceCraftPath(match[2]) : match[2];
    const repository = path === null ? null : sourceCraftRepositoryPath(path);
    return host && repository ? { host, repository } : null;
  }
  return null;
}

export function sourceCraftCloneUrls(repository: string) {
  return {
    nameWithOwner: repository,
    url: `https://${SOURCECRAFT_GIT_HTTPS_HOST}/${repository}.git`,
    sshUrl: `ssh://${SOURCECRAFT_GIT_SSH_HOST}/${repository}.git`,
  };
}

export function sourceCraftRepoApiPath(repository: string): string {
  const [org = "", repo = ""] = repository.split("/");
  return `/repos/${encodeURIComponent(org)}/${encodeURIComponent(repo)}`;
}
