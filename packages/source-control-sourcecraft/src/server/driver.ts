import {
  defineSourceControlDriver,
  withOwnServices,
} from "@t3tools/source-control-core/server/driver";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { definition } from "../shared/definition.ts";

import * as SourceCraftApi from "./SourceCraftApi.ts";
import * as SourceCraftCredentials from "./SourceCraftCredentials.ts";
import * as SourceCraftIssueTracker from "./SourceCraftIssueTracker.ts";
import * as SourceCraftPullRequestProvider from "./SourceCraftPullRequestProvider.ts";
import * as SourceCraftSourceControlProvider from "./SourceCraftSourceControlProvider.ts";
import { parseSourceCraftRemote } from "./sourceCraftHosts.ts";

const services = SourceCraftApi.layer.pipe(Layer.provideMerge(SourceCraftCredentials.layer));

const makeInstance = Effect.gen(function* () {
  const credentials = yield* SourceCraftCredentials.SourceCraftCredentials;
  const host = yield* SourceControlHost.SourceControlHost;

  const [sourceControl, discovery, pullRequests, issues] = yield* Effect.all([
    SourceCraftSourceControlProvider.make,
    SourceCraftSourceControlProvider.makeDiscovery,
    SourceCraftPullRequestProvider.make,
    SourceCraftIssueTracker.make,
  ]);

  const agentEnvironment = Effect.fn("SourceCraftDriver.agentEnvironment")(function* (cwd: string) {
    const remoteUrl = yield* host.git.resolvePrimaryRemoteName(cwd).pipe(
      Effect.flatMap((remote) => host.git.readConfigValue(cwd, `remote.${remote}.url`)),
      Effect.orElseSucceed(() => null),
    );
    const parsed = remoteUrl ? parseSourceCraftRemote(remoteUrl) : null;
    if (parsed === null) return {};
    const token = yield* credentials.envToken(parsed.host);
    return token === null ? {} : { SOURCECRAFT_TOKEN: token };
  });

  return {
    sourceControl,
    discovery,
    pullRequests,
    issues,
    agentEnvironment,
  };
});

export const driver = defineSourceControlDriver({
  kind: definition.kind,
  definition,
  make: withOwnServices(makeInstance, services),
});
