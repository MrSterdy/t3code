import {
  makeProviderSettingsSchema,
  SettingsSecretValue,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  buildCommitUrl,
  changeRequestUrlBelow,
  defineSourceControl,
  isChangeRequestInProjectRepository,
  isChangeRequestOnProjectHost,
  parseChangeRequestPath,
  parseCommitPath,
  parseIssuePath,
  projectChangeRequestHost,
  repositoryUrlFromPagePath,
} from "@t3tools/source-control-core/shared/definition";
import { icon } from "./icon.ts";

/**
 * SourceCraft splits web (`sourcecraft.dev`), HTTPS git (`git.sourcecraft.dev`), and SSH git
 * (`ssh.sourcecraft.dev`) across separate hostnames that all map to the canonical web host.
 */
export const SOURCECRAFT_WEB_HOST = "sourcecraft.dev";
const SOURCECRAFT_REMOTE_HOSTS = new Set([
  "sourcecraft.dev",
  "git.sourcecraft.dev",
  "ssh.sourcecraft.dev",
]);

const CHANGE_REQUEST_PATH = /^\/([^/]+\/[^/]+)\/pulls?\/(\d+)(?:\/|$)/u;
const COMMIT_PATH = /^\/([^/]+\/[^/]+)\/commits?\/([0-9a-f]+)\/?$/iu;
const ISSUE_PATH = /^\/([^/]+\/[^/]+)\/issues\/(\d+)(?:\/|$)/u;
const REPOSITORY_PAGE_PATH =
  /^\/([^/]+\/[^/]+)\/(?:browse|tree|blob|pulls?|issues|commits?|cicd)\/[^/]/u;
const CHECKOUT_COMMAND = /^src\s+pr\s+checkout\s+(\S.*)$/iu;

function isSourceCraftWebHost(hostname: string): boolean {
  return hostname.toLowerCase() === SOURCECRAFT_WEB_HOST;
}

function parseChangeRequestUrl(url: URL) {
  return isSourceCraftWebHost(url.hostname)
    ? parseChangeRequestPath(url, CHANGE_REQUEST_PATH)
    : null;
}

const KIND = SourceControlProviderKind.make("sourcecraft");

export function decodeSourceCraftPath(path: string): string | null {
  try {
    const segments = path.split("/").map(decodeURIComponent);
    return segments.some((segment) => /[\s/]/u.test(segment)) ? null : segments.join("/");
  } catch {
    return null;
  }
}

export const settings = makeProviderSettingsSchema({
  token: SettingsSecretValue.pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
    Schema.annotateKey({
      title: "Personal access token",
      description:
        "A SourceCraft personal access token (PAT), used before SOURCECRAFT_TOKEN and the src CLI login.",
      providerSettingsForm: { control: "password" },
    }),
  ),
});
export type SourceCraftSettings = typeof settings.Type;

export const definition = defineSourceControl({
  kind: KIND,
  label: "SourceCraft",
  pickerLabel: "SourceCraft",
  icon,
  changeRequest: {
    shortLabel: "PR",
    shortLabelWithArticle: "a PR",
    singular: "pull request",
    plural: "pull requests",
  },
  repositoryPathHint: "org/repo",
  repositorySelector: ({ displayName, owner, name }) => {
    const path = displayName || (owner && name ? `${owner}/${name}` : "");
    return decodeSourceCraftPath(path)?.replace(/\.git$/u, "") || null;
  },
  publicHost: SOURCECRAFT_WEB_HOST,
  publishDescription: SOURCECRAFT_WEB_HOST,
  publishHost: () => SOURCECRAFT_WEB_HOST,
  newRepositoryOwner: (account) => (account ? { owner: account } : null),
  defaultCloneTransport: "ssh",
  changeRequestUrl: ({ host, repository, number, webUrl }) =>
    webUrl
      ? changeRequestUrlBelow(webUrl, `pulls/${number}`)
      : `https://${SOURCECRAFT_REMOTE_HOSTS.has(host.toLowerCase()) ? SOURCECRAFT_WEB_HOST : host}/${repository}/pulls/${number}`,
  parseChangeRequestUrl,
  parseIssueUrl: (url) => {
    const link = isSourceCraftWebHost(url.hostname) ? parseIssuePath(url, ISSUE_PATH) : null;
    const scope = link && decodeSourceCraftPath(link.scope)?.toLowerCase();
    return link && scope ? { ...link, scope } : null;
  },
  commitUrl: (input) =>
    buildCommitUrl(
      {
        ...input,
        host: SOURCECRAFT_REMOTE_HOSTS.has(input.host.toLowerCase())
          ? SOURCECRAFT_WEB_HOST
          : input.host,
      },
      "commit",
    ),
  parseCommitUrl: (url) =>
    isSourceCraftWebHost(url.hostname) ? parseCommitPath(url, COMMIT_PATH) : null,
  repositoryUrlFromPage: (url) => {
    if (!isSourceCraftWebHost(url.hostname)) return null;
    if (parseCommitPath(url, COMMIT_PATH)) return repositoryUrlFromPagePath(url, COMMIT_PATH);
    return repositoryUrlFromPagePath(url, REPOSITORY_PAGE_PATH);
  },
  changeRequestUrlFromReferenceAutolink: () => null,
  changeRequestActions: new Set(["ready", "draft", "close", "reopen", "merge"] as const),
  checkoutCommand: ({ number }) => `src pr checkout ${number}`,
  changeRequestCloseCommand: /\bsrc\s+pr\s+(?:merge|discard)\b/u,
  authorProfileUrl: ({ login }) => `https://${SOURCECRAFT_WEB_HOST}/${encodeURIComponent(login)}`,
  reviewSummaryRequired: () => false,
  checkoutCommandArgument: (input) => CHECKOUT_COMMAND.exec(input)?.[1]?.trim() ?? null,
  isChangeRequestReference: (url) => parsePullRequestUrl(url) !== null,
  checkoutChangeRequestHost: () => null,
  recognizeRemote: ({ hostname }) =>
    SOURCECRAFT_REMOTE_HOSTS.has(hostname.toLowerCase())
      ? { kind: KIND, name: "SourceCraft", baseUrl: `https://${SOURCECRAFT_WEB_HOST}` }
      : null,
  isChangeRequestInRepository: (identity, link) =>
    isChangeRequestInProjectRepository(projectChangeRequestHost(identity, KIND), identity, link),
  canReadChangeRequestOnHost: (identity, link) =>
    isChangeRequestOnProjectHost(projectChangeRequestHost(identity, KIND), identity, link),
  settings,
});

export function parsePullRequestUrl(value: string) {
  try {
    return parseChangeRequestUrl(new URL(value));
  } catch {
    return null;
  }
}
