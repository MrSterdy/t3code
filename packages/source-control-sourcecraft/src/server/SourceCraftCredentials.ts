import {
  requireSettingsSecretLiteral,
  type SettingsSecretUnresolvedError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { readSourceControlHostSettings } from "@t3tools/source-control-core/shared/definition";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as SourceCraftClient from "../shared/definition.ts";
import { canonicalSourceCraftHost, SOURCECRAFT_HOST } from "./sourceCraftHosts.ts";

export interface SourceCraftCredential {
  readonly host: typeof SOURCECRAFT_HOST;
  readonly token: Redacted.Redacted<string>;
  readonly source: "settings" | "env";
}

export class SourceCraftNotSignedInError extends Schema.TaggedError<SourceCraftNotSignedInError>()(
  "SourceCraftNotSignedInError",
  { host: Schema.String },
) {
  override get message(): string {
    return `No SourceCraft credential for ${this.host}: add a Personal Access Token in Settings → Source control & issues, set SOURCECRAFT_TOKEN, or sign in with the SourceCraft CLI (\`src auth login\`).`;
  }
}

export type SourceCraftCredentialUnavailableError =
  | SourceCraftNotSignedInError
  | SettingsSecretUnresolvedError;

export class SourceCraftCredentials extends Context.Service<
  SourceCraftCredentials,
  {
    readonly get: (
      host: string,
    ) => Effect.Effect<SourceCraftCredential, SourceCraftCredentialUnavailableError>;
    readonly envToken: (host: string) => Effect.Effect<Redacted.Redacted<string> | null>;
  }
>()("@t3tools/source-control-sourcecraft/server/SourceCraftCredentials") {}

export function environmentToken(
  host: string,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  if (canonicalSourceCraftHost(host) === null) return null;
  return env.SOURCECRAFT_TOKEN?.trim() || null;
}

/** @public */
export const make = Effect.gen(function* () {
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const environment = yield* HostProcess.Environment;

  const fromSettings = (host: string) =>
    canonicalSourceCraftHost(host) === null
      ? Effect.succeed(null)
      : sourceControlHost.settings.getWithSecrets(SourceCraftClient.definition.kind).pipe(
          Effect.map((settings) => ({
            token: readSourceControlHostSettings(
              SourceCraftClient.settings,
              settings.sourceControlHosts[SourceCraftClient.definition.kind],
            ).token,
            secretProviders: settings.secretProviders,
          })),
          Effect.orElseSucceed(() => ({ token: undefined, secretProviders: {} })),
          Effect.flatMap(({ token, secretProviders }) =>
            requireSettingsSecretLiteral(token, secretProviders),
          ),
          Effect.map((token) => token.trim() || null),
        );

  return SourceCraftCredentials.of({
    get: Effect.fn("SourceCraftCredentials.get")(function* (host) {
      const canonical = canonicalSourceCraftHost(host);
      if (canonical === null) {
        return yield* new SourceCraftNotSignedInError({ host });
      }
      const saved = yield* fromSettings(canonical);
      if (saved !== null) {
        return {
          host: canonical,
          token: Redacted.make(saved),
          source: "settings" as const,
        };
      }
      const fromEnv = environmentToken(canonical, environment);
      if (fromEnv !== null) {
        return {
          host: canonical,
          token: Redacted.make(fromEnv),
          source: "env" as const,
        };
      }
      return yield* new SourceCraftNotSignedInError({ host: canonical });
    }),
    envToken: Effect.fn("SourceCraftCredentials.envToken")(function* (host) {
      const canonical = canonicalSourceCraftHost(host);
      if (canonical === null) return null;
      const saved = yield* fromSettings(canonical).pipe(Effect.orElseSucceed(() => null));
      return saved === null ? null : Redacted.make(saved);
    }),
  });
});

export const layer = Layer.effect(SourceCraftCredentials, make);
