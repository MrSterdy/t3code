import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as SourceCraftCredentials from "./SourceCraftCredentials.ts";
import {
  canonicalSourceCraftHost,
  SOURCECRAFT_API_ORIGIN,
  SOURCECRAFT_HOST,
} from "./sourceCraftHosts.ts";

const NO_REDIRECT: RequestInit = { redirect: "manual" };
const TIMEOUT = Duration.seconds(30);
const CLI_TIMEOUT_MS = 20_000;
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const SourceCraftApiFailure = Schema.Literals([
  "missing-tool",
  "unauthenticated",
  "forbidden",
  "rate-limited",
  "not-found",
  "failed",
]);

export class SourceCraftApiError extends Schema.TaggedError<SourceCraftApiError>()(
  "SourceCraftApiError",
  {
    host: Schema.String,
    operation: Schema.String,
    status: Schema.NullOr(Schema.Int),
    reason: SourceCraftApiFailure,
    detail: Schema.String,
    userFacingDetail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `SourceCraft ${this.operation} failed on ${this.host}: ${this.detail}`;
  }
}

export interface SourceCraftApiRequest {
  readonly host: string;
  readonly operation: string;
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly path: string;
  readonly body?: unknown;
}

export class SourceCraftApi extends Context.Service<
  SourceCraftApi,
  {
    readonly request: (input: SourceCraftApiRequest) => Effect.Effect<string, SourceCraftApiError>;
    readonly fetchPresignedText: (input: {
      readonly host: string;
      readonly operation: string;
      readonly url: string;
    }) => Effect.Effect<string, SourceCraftApiError>;
  }
>()("@t3tools/source-control-sourcecraft/server/SourceCraftApi") {}

const decodeErrorBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      message: Schema.optional(Schema.String),
      error_code: Schema.optional(Schema.String),
      detail: Schema.optional(Schema.String),
    }),
  ),
);

const reasonForStatus = (status: number): typeof SourceCraftApiFailure.Type =>
  status === 401
    ? "unauthenticated"
    : status === 403
      ? "forbidden"
      : status === 429
        ? "rate-limited"
        : status === 404
          ? "not-found"
          : "failed";

const MAX_PROBLEM_TEXT = 300;
const boundedText = (text: string | undefined) => {
  const line = text?.replace(/\s+/gu, " ").trim();
  if (!line) return undefined;
  return line.length > MAX_PROBLEM_TEXT ? `${line.slice(0, MAX_PROBLEM_TEXT)}…` : line;
};

/** @public */
export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const credentials = yield* SourceCraftCredentials.SourceCraftCredentials;
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const workingDirectory = yield* HostProcess.WorkingDirectory;

  const isSourceCraftCli = Effect.fn("SourceCraftApi.isSourceCraftCli")(function* () {
    const result = yield* sourceControlHost.process
      .run({
        operation: "SourceCraftApi.probeCli",
        command: "src",
        args: ["auth", "status", "--help"],
        cwd: workingDirectory,
        timeoutMs: 5_000,
      })
      .pipe(Effect.option);
    if (Option.isNone(result)) return false;
    return /sourcecraft/iu.test(`${result.value.stdout}\n${result.value.stderr}`);
  });

  const requestViaCli = Effect.fn("SourceCraftApi.requestViaCli")(function* (
    input: SourceCraftApiRequest,
    host: string,
    fail: (
      fields: Pick<SourceCraftApiError, "status" | "reason" | "detail"> & {
        cause?: unknown;
      },
    ) => SourceCraftApiError,
  ) {
    const confirmed = yield* isSourceCraftCli();
    if (!confirmed) {
      return yield* fail({
        status: null,
        reason: "unauthenticated",
        detail:
          "No SourceCraft token configured. Add a Personal Access Token in Settings → Source control & issues, set SOURCECRAFT_TOKEN, or sign in with SourceCraft CLI (`src auth login`).",
      });
    }
    const method = input.method ?? "GET";
    const apiPath = input.path.startsWith("/") ? input.path.slice(1) : input.path;
    const args = ["api", "-X", method, apiPath];
    const stdin = input.body === undefined ? undefined : encodeJson(input.body);
    if (stdin !== undefined) {
      args.push("--input", "-");
    }
    const output = yield* sourceControlHost.process
      .run({
        operation: `SourceCraftApi.cli.${input.operation}`,
        command: "src",
        args,
        cwd: workingDirectory,
        ...(stdin === undefined ? {} : { stdin }),
        timeoutMs: CLI_TIMEOUT_MS,
      })
      .pipe(
        Effect.mapError((error) => {
          if (
            error._tag === "VcsProcessSpawnError" &&
            error.cause instanceof PlatformError.PlatformError &&
            error.cause.reason._tag === "NotFound"
          ) {
            return fail({
              status: null,
              reason: "missing-tool",
              detail: "SourceCraft CLI (`src`) is not installed and no PAT token is configured.",
              cause: error,
            });
          }
          const combined = error.message;
          const statusMatch = /\bHTTP\s+(\d{3})\b/iu.exec(combined);
          const status = statusMatch ? Number(statusMatch[1]) : null;
          const reason: typeof SourceCraftApiFailure.Type =
            status !== null
              ? reasonForStatus(status)
              : /unauthenticated|not logged in|unauthorized|login/iu.test(combined)
                ? "unauthenticated"
                : /not found|404/iu.test(combined)
                  ? "not-found"
                  : /forbidden|permission|403/iu.test(combined)
                    ? "forbidden"
                    : /rate.?limit|429/iu.test(combined)
                      ? "rate-limited"
                      : "failed";
          return fail({
            status,
            reason,
            detail: boundedText(combined) ?? `SourceCraft CLI request failed on ${host}.`,
            cause: error,
          });
        }),
      );
    return output.stdout;
  });

  const request = Effect.fn("SourceCraftApi.request")(function* (input: SourceCraftApiRequest) {
    const fail = (
      fields: Pick<SourceCraftApiError, "status" | "reason" | "detail"> & { cause?: unknown },
    ) =>
      new SourceCraftApiError({
        host: input.host,
        operation: input.operation,
        status: fields.status,
        reason: fields.reason,
        detail: fields.detail,
        ...(fields.cause === undefined ? {} : { cause: fields.cause }),
      });

    const host = canonicalSourceCraftHost(input.host);
    if (host === null) {
      return yield* fail({
        status: null,
        reason: "failed",
        detail: `SourceCraft lives on ${SOURCECRAFT_HOST}, not ${input.host}.`,
      });
    }

    const method = input.method ?? "GET";
    yield* Effect.annotateCurrentSpan({
      "sourcecraft.host": host,
      "sourcecraft.operation": input.operation,
      "http.request.method": method,
    });

    const credentialResult = yield* Effect.result(credentials.get(host));
    if (credentialResult._tag === "Failure") {
      if (credentialResult.failure._tag === "SettingsSecretUnresolvedError") {
        return yield* fail({
          status: null,
          reason: "unauthenticated",
          detail: credentialResult.failure.message,
          cause: credentialResult.failure,
        });
      }
      // Fall back to authenticated `src api` CLI session when no PAT is set.
      return yield* requestViaCli(input, host, fail);
    }

    const url = `${SOURCECRAFT_API_ORIGIN}${input.path.startsWith("/") ? input.path : `/${input.path}`}`;
    const base = HttpClientRequest.make(method)(url).pipe(
      HttpClientRequest.bearerToken(Redacted.value(credentialResult.success.token)),
      HttpClientRequest.setHeaders({ accept: "application/json", "user-agent": "t3code" }),
    );

    const response = yield* Effect.gen(function* () {
      const res = yield* httpClient
        .execute(
          input.body === undefined ? base : base.pipe(HttpClientRequest.bodyJsonUnsafe(input.body)),
        )
        .pipe(
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
          Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT),
        );
      return {
        status: res.status,
        text: yield* res.text,
      };
    }).pipe(
      Effect.timeout(TIMEOUT),
      Effect.mapError((cause) =>
        fail({ status: null, reason: "failed", detail: "Could not reach SourceCraft API.", cause }),
      ),
    );

    yield* Effect.annotateCurrentSpan({ "http.response.status_code": response.status });
    if (response.status >= 200 && response.status < 300) {
      return response.text;
    }

    const problem = Option.getOrUndefined(decodeErrorBody(response.text));
    return yield* fail({
      status: response.status,
      reason: reasonForStatus(response.status),
      detail:
        boundedText(problem?.message ?? problem?.detail ?? problem?.error_code) ??
        `SourceCraft answered HTTP ${response.status}.`,
    });
  });

  const fetchPresignedText = Effect.fn("SourceCraftApi.fetchPresignedText")(function* (input: {
    readonly host: string;
    readonly operation: string;
    readonly url: string;
  }) {
    const parsed = URL.parse(input.url);
    if (parsed === null || parsed.protocol !== "https:") {
      return yield* new SourceCraftApiError({
        host: input.host,
        operation: input.operation,
        status: null,
        reason: "failed",
        detail: "SourceCraft returned an invalid diff download URL.",
      });
    }
    const response = yield* Effect.gen(function* () {
      const res = yield* httpClient
        .execute(
          HttpClientRequest.get(parsed.href).pipe(
            HttpClientRequest.setHeaders({ "user-agent": "t3code" }),
          ),
        )
        .pipe(Effect.provideService(HttpClient.TracerDisabledWhen, () => true));
      return { status: res.status, text: yield* res.text };
    }).pipe(
      Effect.timeout(TIMEOUT),
      Effect.mapError(
        (cause) =>
          new SourceCraftApiError({
            host: input.host,
            operation: input.operation,
            status: null,
            reason: "failed",
            detail: "Could not download SourceCraft pull request diff.",
            cause,
          }),
      ),
    );
    if (response.status < 200 || response.status >= 300) {
      return yield* new SourceCraftApiError({
        host: input.host,
        operation: input.operation,
        status: response.status,
        reason: reasonForStatus(response.status),
        detail: `SourceCraft diff download answered HTTP ${response.status}.`,
      });
    }
    return response.text;
  });

  return SourceCraftApi.of({ request, fetchPresignedText });
});

export const layer = Layer.effect(SourceCraftApi, make);
