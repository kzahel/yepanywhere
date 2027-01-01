import { z } from "zod";
import {
  SCHEDULES_GUARDRAIL,
  scheduleHelpSection,
} from "./schedule-contracts.js";

// This module must not import ./contracts.js, which passes its operation table
// in: contracts.ts exports the bound apiHelp and apiSchema, so an import back
// would be a cycle.

interface DocumentedOperation {
  id: string;
  path: string;
  method?: "POST";
  request?: z.ZodType;
  response: z.ZodType;
}

interface OperationProse {
  summary: string;
  description: string;
  example: string;
}

/** What contracts.ts knows about the API, rendered here as help and OpenAPI. */
export interface ApiCatalog {
  revision: string;
  operations: readonly DocumentedOperation[];
  documentation: Readonly<Record<string, OperationProse>>;
  /** Query fields by operation id; a field that rejects undefined is required. */
  queries: Readonly<Record<string, Readonly<Record<string, z.ZodType>>>>;
  /** The response most commands share; always the Receipt component. */
  receipt: z.ZodType;
  /** Names for schemas that several operations repeat. */
  sharedSchemas: Readonly<Record<string, z.ZodType>>;
}

const topics = {
  sessions:
    "find projects and sessions, paging, catalog.complete, sessionScope, read and follow conversations",
  create:
    "create, AAR or direct routing, attachments, receipts, sending input (steer vs queued), compaction, resume",
  control:
    "answer requests, cancel, stop, switch router account, title and labels, waits on external work",
  schedules: "guardrails, one-shot and cron work",
  errors: "status codes, error.code values, what an observation proves",
} as const;
export type HelpTopic = keyof typeof topics;
export const helpTopics = Object.keys(topics) as HelpTopic[];

export const helpTopicQuery = z
  .enum(helpTopics)
  .optional()
  .describe("Read one topic guide. Cannot be combined with operation.");

const errorDescriptions = {
  400: "invalid_request: malformed pagination/conversation window or unsupported query parameters.",
  401: "Authentication missing, invalid or expired. Host authentication may return its existing error format.",
  403: "Request denied by host, origin, custom-header or principal policy. The hosting security layer may use its existing error format.",
  404: "Unknown resource/server, schedule_not_found, wait_not_found, or session absent/inaccessible/ambiguous in a complete catalog; anchor_unavailable means choose another history window explicitly. No target fallback.",
  409: "request_id_conflict: retry key names a different payload; identity_pending: owning session is not bound yet; schedule_limit_reached: 50 schedules are already active; schedule_completed: set a future time before resuming a completed one-shot; schedule_revision_conflict: the schedule changed during this edit, so read it and retry; session_not_ready: target is launching (follow its creation receipt) or the previous provider shutdown is unverified; session_not_running: use resumeSession for a stopped session; session_already_running: resume requires a stopped session without a queued resume; compaction_unsupported: this session cannot queue compaction; compaction_continuation_unsupported: afterCompaction does not match the harness; input_not_pending/input_not_cancellable: the queued input can no longer be removed; wait_limit_reached: 64 waits are already pending on the session; wait_already_resolved: that waitId is settled, so register new work under a new one.",
  500: "internal_error: unexpected read failure; private exception details are not returned.",
  503: "catalog_not_ready: session absence is uncertain in an incomplete catalog; controller_unavailable: the catalog owner is detached/reloading. Retry reads later; neither means the session was deleted. conversation_unavailable means history could not be acquired or projected, including unsupported/unreadable sources or the acquisition deadline. Usable size-limited windows return partial coverage instead; do not infer successful completion.",
} as const;
type ErrorStatus = keyof typeof errorDescriptions;
const errorStatuses = Object.keys(errorDescriptions).map(
  Number,
) as ErrorStatus[];

/** Schemas name each status; help?topic=errors explains it. */
const briefErrorDescriptions: Record<ErrorStatus, string> = {
  400: "invalid_request",
  401: "Unauthenticated",
  403: "Forbidden",
  404: "Not found",
  409: "Conflict",
  500: "internal_error",
  503: "Not ready",
};

const methodOf = (operation: DocumentedOperation) => operation.method ?? "GET";
const publicPath = (operation: DocumentedOperation) =>
  `/v0${operation.path.replace(/:([A-Za-z]+)/g, "{$1}")}`;

export interface HelpSelection {
  operation?: string;
  topic?: HelpTopic;
  /** Set when a server-addressed path asked, so links stay on that target. */
  targetServerId?: string;
}

export function renderApiHelp(
  catalog: ApiCatalog,
  { operation, topic, targetServerId }: HelpSelection,
): string {
  const docsRoot = targetServerId
    ? `/v0/servers/${encodeURIComponent(targetServerId)}`
    : "/v0";
  if (operation) return operationHelp(catalog, operation, docsRoot);
  if (topic)
    return [
      topicGuides[topic](catalog, docsRoot),
      "",
      `Exact fields: GET ${docsRoot}/help?operation=<id> or GET ${docsRoot}/schema?operation=<id>. Index and other topics: GET ${docsRoot}/help.`,
    ].join("\n");
  const self = targetServerId
    ? "serverId=self is the access server, not a peer: address this target by its own id."
    : "serverId=self is this server; /v0/servers lists peers.";
  return defaultHelp(catalog, docsRoot, self);
}

function defaultHelp(
  catalog: ApiCatalog,
  docsRoot: string,
  self: string,
): string {
  const serverRoot = "/v0/servers/{serverId}";
  return [
    "# Yep Anywhere HTTP API v0",
    "",
    `Revision: ${catalog.revision}. Unstable: routes, fields and behavior may change.`,
    "",
    `Agents send the launch bearer with every request, over AGENT_YA_V0_SOCKET (Windows: loopback AGENT_YA_V0_URL). Never guess a port or credential. ${self} Use read-only launch credentials for inspection; commands need a management grant.`,
    "",
    `Focused docs: GET ${docsRoot}/help?operation=<id>, GET ${docsRoot}/help?topic=<topic>, GET ${docsRoot}/schema?operation=<id>. Example: ${docsRoot}/schema?operation=createSession`,
    "",
    "## Topics",
    "",
    ...helpTopics.map((topic) => `- ${topic}: ${topics[topic]}`),
    "",
    "## Before you write",
    "",
    "- Every POST needs an Idempotency-Key header (8–128 characters). Retry with the same key and body.",
    '- Claude, Codex and Antigravity launch through AAR, inheriting your router selection; "routing":"direct" skips it.',
    "- A 202 receipt proves admission, not delivery or completion. Follow it, then read the conversation.",
    `- Stopped session: POST ${serverRoot}/sessions/{sessionId}/resume. Other router account: POST ${serverRoot}/sessions/{sessionId}/router-account.`,
    `- Schedules: ${SCHEDULES_GUARDRAIL}`,
    "",
    "## Operation index",
    "",
    `… stands for ${serverRoot}.`,
    "",
    "| Operation | Method | Path |",
    "| --- | --- | --- |",
    ...catalog.operations.map(
      (operation) =>
        `| \`${operation.id}\` | ${methodOf(operation)} | ${publicPath(operation).replace(serverRoot, "…")} |`,
    ),
  ].join("\n");
}

function operationHelp(
  catalog: ApiCatalog,
  id: string,
  docsRoot: string,
): string {
  const operation = catalog.operations.find((item) => item.id === id)!;
  const prose = catalog.documentation[id]!;
  const method = methodOf(operation);
  const notes = operation.request
    ? shortenProse(jsonSchema(operation.request)).notes
    : [];
  return [
    `# ${prose.summary}`,
    `${method} ${publicPath(operation)}`,
    prose.description,
    `Example: ${method} ${prose.example}`,
    ...(notes.length
      ? [
          `## Field notes\n\nThe schema shortens these fields.\n\n${notes
            .map(({ field, text }) => `- ${field}: ${text}`)
            .join("\n")}`,
        ]
      : []),
    `Exact schema: GET ${docsRoot}/schema?operation=${id}`,
  ].join("\n\n");
}

const describeOperations = (catalog: ApiCatalog, ids: readonly string[]) =>
  ids.flatMap((id) => {
    const operation = catalog.operations.find((item) => item.id === id)!;
    const prose = catalog.documentation[id]!;
    return [
      `\`${id}\`: ${methodOf(operation)} ${prose.example}`,
      prose.description,
      "",
    ];
  });

const topicGuides: Record<
  HelpTopic,
  (catalog: ApiCatalog, docsRoot: string) => string
> = {
  sessions: (catalog) =>
    [
      "# Find and read sessions",
      "",
      ...describeOperations(catalog, [
        "projects",
        "sessions",
        "session",
        "conversation",
        "followConversation",
        "sessionScope",
      ]),
      "Use projectId and sessionId from the target's collections, URL-encoding path ids and query values. Sessions, projects and paths are server-local.",
      "",
      "Collections return {items, nextCursor, catalog?}. Follow non-null nextCursor using cursor with the same filters and limit. Limit defaults to 50, maximum 100. Cursors are offsets, not snapshots: concurrent changes can shift pages. Grants filter before paging. catalog.complete=false means missing entries are uncertain; refreshing reports shared background observation, not work your request must poll forever.",
    ].join("\n"),
  create: (catalog) =>
    [
      "# Create, send and verify",
      "",
      "Stage files with uploadAttachment, then pass the returned IDs in attachmentIds. For a file-only turn, use empty prompt/text. See focused uploadAttachment help for chunking.",
      "",
      "POST /v0/servers/{serverId}/sessions with JSON {projectId,provider?,model?,prompt} and an 8–128 character Idempotency-Key. Retry with the same key and body. Read selection?provider=<id> for models. Pi, Claude Gateway and other direct-only providers need no router fields.",
      "",
      'Claude, Codex and Antigravity default to AAR discovery. Query routing=direct for their direct catalog. A local routed caller inherits its selection on the same provider. To skip inheritance or use a different AAR provider, send "routing":"direct" or specify a pool/account and model. Optional routerId pins the router; an ambiguous selection requires it. Selection is an observation: launch rechecks eligibility.',
      "",
      "## Receipts",
      "",
      "Creation returns 202 with a receipt {id,sessionId,state,delivery,completion,...} that lasts until the server restarts. A receipt can name a reserved sessionId during dispatching or queued. Session detail can report state=launching during that window. GET /v0/servers/{serverId}/receipts/{receiptId}/follow?waitMs=4000 to observe admission. Reissue with after={cursor}; changed replies replace the receipt. Once accepted, read /sessions/{sessionId} (or /sessions/{sessionId}/follow for state-only waits) for effective settings, routing and state. Read /sessions/{sessionId}/conversation or /conversation/follow for the actual answer.",
      "",
      "## Sending input (steer vs queued) and compaction",
      "",
      'POST /v0/servers/{serverId}/sessions/{sessionId}/inputs with Idempotency-Key and JSON {type:"prompt",text,attachmentIds?,delivery?:"steer"|"deferred"|"patient",steerAfterSeconds?} or {type:"compact",instructions?,afterCompaction?,delivery?:"deferred"|"patient"}. Prompt delivery defaults to steer (joining an active turn at its next safe point without interrupting a running tool where supported, or immediately when idle); pass delivery:"deferred" (or steerAfterSeconds, which defaults delivery to deferred) only when the prompt should wait for the current turn to end, or delivery:"patient" to wait for background work too. Compaction defaults to deferred. Repeat the identical key/body to recover the same receipt. GET the same path for pending queued input, and POST .../inputs/{inputId}/cancel to remove one. Follow the receipt for input.status, delivery=consumed and compaction completion, and the conversation for the reply. To compact yourself and continue, queue a deferred compact, then your continuation prompt, then end your turn; compaction starts at turn end even while background tasks run. Antigravity: continuation as compact instructions, afterCompaction:"continue". GET /sessions/{sessionId}/relationships under the same server prefix for trusted creator session/server and initiated receipts. Prompt completion remains unknown; inspect the requested result in the conversation.',
      "",
      "## Resume a stopped session",
      "",
      `POST ${catalog.documentation.resumeSession!.example} with Idempotency-Key and JSON {prompt,attachmentIds?}. Resume inherits saved settings and the current router pin. Use createInput for a running session.`,
    ].join("\n"),
  control: (catalog) =>
    [
      "# Control a session",
      "",
      ...describeOperations(catalog, [
        "requests",
        "respond",
        "cancel",
        "stop",
        "updateSessionMetadata",
        "waits",
        "createWait",
        "updateWait",
        "resolveWait",
      ]),
      "## Switch an existing session's router account",
      "",
      `POST ${catalog.documentation.switchRouterAccount!.example} with Idempotency-Key. Send {routerId?,routerPoolId,routerAccountId} or {direct:true}. Omit routerId to use the connected router that offers the pool. A changed pin stops a running provider. Follow the receipt for the new pin or failure.`,
    ].join("\n"),
  schedules: (catalog, docsRoot) =>
    [
      scheduleHelpSection()
        .replace(/^## /, "# ")
        .replaceAll("/v0/help?", `${docsRoot}/help?`),
      "",
      ...catalog.operations
        .filter((operation) => operation.path.includes("/schedules"))
        .map(
          (operation) =>
            `- \`${operation.id}\`: ${methodOf(operation)} ${publicPath(operation)}. ${catalog.documentation[operation.id]!.summary}.`,
        ),
    ].join("\n"),
  errors: () =>
    [
      "# Errors and observation",
      "",
      ...errorStatuses.map(
        (status) => `- ${status}: ${errorDescriptions[status]}`,
      ),
      "",
      "V0 handler errors use {error: {code, message}}. Host authentication/policy errors can use JSON/text formats. Responses are no-store. Session state is an observation, not proof of turn completion. Reads start no model call, scanner or retry loop. Explicitly authorized commands use native ownership and retry receipts that last for the server process; a restart forgets them.",
    ].join("\n"),
};

interface JsonSchema {
  [keyword: string]: unknown;
}

function jsonSchema(schema: z.ZodType): JsonSchema {
  const { $schema: _dialect, ...body } = z.toJSONSchema(schema, {
    // Zod spells out the pattern that the format already names.
    override: ({ jsonSchema: node }) => {
      if (node.format === "uuid") delete node.pattern;
    },
  });
  return body;
}

const isSchema = (value: unknown): value is JsonSchema =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What `visit` is told for the element schema of an array. */
const ELEMENT = "[]";

/**
 * Copies a schema, replacing each schema directly inside it. `step` is the
 * property name, ELEMENT, or empty where the child describes the same value.
 */
function mapSubschemas(
  schema: JsonSchema,
  visit: (child: JsonSchema, step: string) => JsonSchema,
): JsonSchema {
  return Object.fromEntries(
    Object.entries(schema).map(([keyword, value]) => {
      switch (keyword) {
        case "properties":
          return [
            keyword,
            Object.fromEntries(
              Object.entries(value as Record<string, JsonSchema>).map(
                ([name, child]) => [name, visit(child, name)],
              ),
            ),
          ];
        case "anyOf":
        case "oneOf":
        case "allOf":
          return [
            keyword,
            (value as JsonSchema[]).map((child) => visit(child, "")),
          ];
        case "items":
        case "additionalProperties":
          return [keyword, isSchema(value) ? visit(value, ELEMENT) : value];
        default:
          return [keyword, value];
      }
    }),
  );
}

const firstSentence = (text: string) =>
  text.match(/^.*?[.](?=\s)/s)?.[0] ?? text;

/** Cuts descriptions to a first sentence; notes keep the whole of those cut. */
function shortenProse(schema: JsonSchema) {
  const notes: { field: string; text: string }[] = [];
  const shorten = (node: JsonSchema, field: string): JsonSchema => {
    const { description } = node;
    const brief =
      typeof description === "string" ? firstSentence(description) : undefined;
    if (typeof description === "string" && brief !== description)
      notes.push({ field: field || "body", text: description });
    return {
      ...mapSubschemas(node, (child, step) =>
        shorten(
          child,
          step === ELEMENT || !field || !step
            ? `${field}${step}`
            : `${field}.${step}`,
        ),
      ),
      ...(brief === undefined ? {} : { description: brief }),
    };
  };
  return { schema: shorten(schema, ""), notes };
}

const withoutProse = (schema: JsonSchema): JsonSchema =>
  mapSubschemas(withoutDescription(schema), withoutProse);

/** Smaller schemas cost about as much as the reference replacing them. */
const MIN_SHARED_BYTES = 120;

const pascal = (text: string) =>
  text.replace(/(?:^|[^A-Za-z0-9]+)([A-Za-z0-9])/g, (_, first: string) =>
    first.toUpperCase(),
  );

/** Moves schemas that one document repeats into its components.schemas. */
class SharedSchemas {
  readonly components: Record<string, JsonSchema> = {};
  private readonly uses = new Map<string, number>();
  private readonly pinned = new Set<string>();
  private readonly names = new Map<string, string>();
  private readonly knownNames: ReadonlyMap<string, string>;

  constructor(known: ApiCatalog["sharedSchemas"]) {
    this.knownNames = new Map(
      Object.entries(known).flatMap(([name, known]) => {
        const schema = jsonSchema(known);
        return [schema, shortenProse(schema).schema, withoutProse(schema)].map(
          (variant) => [shapeOf(variant), name] as const,
        );
      }),
    );
  }

  /**
   * Counts one use of a schema, and of its parts the first time it is seen,
   * because a component holds them once. Arrays never become components.
   */
  count(schema: JsonSchema): void {
    const shape = shapeOf(schema);
    const uses = (this.uses.get(shape) ?? 0) + 1;
    this.uses.set(shape, uses);
    if (uses === 1 || schema.type === "array") this.countParts(schema);
  }

  /** For a schema whose own keywords must stay readable where it is used. */
  countParts(schema: JsonSchema): void {
    mapSubschemas(schema, (child) => {
      this.count(child);
      return child;
    });
  }

  /** Makes a schema a component even in a document that uses it once. */
  pin(schema: JsonSchema): void {
    this.pinned.add(shapeOf(schema));
  }

  reference(schema: JsonSchema, hint: string): JsonSchema {
    const shape = shapeOf(schema);
    if (
      shape.length < MIN_SHARED_BYTES ||
      (this.uses.get(shape) === 1 && !this.pinned.has(shape)) ||
      // Its element is the part worth a name.
      schema.type === "array"
    )
      return this.inline(schema, hint);
    const { description, ...body } = schema;
    let name = this.names.get(shape);
    if (!name) {
      name = this.nameFor(shape, hint);
      this.names.set(shape, name);
      this.components[name] = this.inline(body, name);
    }
    return {
      ...schemaReference(name),
      ...(description === undefined ? {} : { description }),
    };
  }

  inline(schema: JsonSchema, hint: string): JsonSchema {
    return mapSubschemas(schema, (child, step) =>
      this.reference(
        child,
        step === ELEMENT
          ? hint.replace(/ies$/, "y").replace(/s$/, "")
          : step === "" || step === "items"
            ? hint
            : step,
      ),
    );
  }

  private nameFor(shape: string, hint: string): string {
    const base = this.knownNames.get(shape) ?? pascal(hint);
    const taken = new Set(this.names.values());
    let name = base;
    for (let suffix = 2; taken.has(name); suffix += 1)
      name = `${base}${suffix}`;
    return name;
  }
}

/** Two schemas that differ only in their own description share a component. */
const shapeOf = ({ description: _description, ...body }: JsonSchema) =>
  JSON.stringify(body);

const pathParameterDescriptions: Record<string, string> = {
  serverId: "self, or a peer id from /v0/servers.",
  inputId: "From this session's inputs list.",
  scheduleId: "From this server's schedules.",
  waitId: "From this session's waits list, URL-encoded.",
  projectId: "From this server's projects.",
  receiptId: "Receipt id returned by a command.",
  requestId: "From this session's requests list.",
  sessionId: "From this server's sessions.",
};

interface Parameter {
  name: string;
  in: "header" | "path" | "query";
  required: boolean;
  description?: string;
  schema: JsonSchema;
}

function operationParameters(
  catalog: ApiCatalog,
  operation: DocumentedOperation,
): Parameter[] {
  return [
    ...(methodOf(operation) === "POST"
      ? [
          {
            name: "Idempotency-Key",
            in: "header" as const,
            required: true,
            description:
              operation.id === "uploadAttachment"
                ? "One key for all chunks of this file. Retry with the identical offset and body."
                : "Retry with the identical key and body.",
            schema: { type: "string", minLength: 8, maxLength: 128 },
          },
        ]
      : []),
    ...Object.entries(catalog.queries[operation.id] ?? {}).map(
      ([name, schema]) => ({
        name,
        in: "query" as const,
        required: !schema.safeParse(undefined).success,
        ...(schema.description ? { description: schema.description } : {}),
        schema: withoutDescription(jsonSchema(schema)),
      }),
    ),
    ...[...operation.path.matchAll(/:([A-Za-z]+)/g)].map((match) => ({
      name: match[1]!,
      in: "path" as const,
      required: true,
      description: pathParameterDescriptions[match[1]!],
      schema: { type: "string" },
    })),
  ];
}

/** The parameter object already carries it. */
function withoutDescription({
  description: _description,
  ...schema
}: JsonSchema): JsonSchema {
  return schema;
}

interface OperationSchemas {
  operation: DocumentedOperation;
  description: string;
  parameters: Parameter[];
  request?: JsonSchema;
  response: JsonSchema;
}

function operationSchemas(
  catalog: ApiCatalog,
  operation: DocumentedOperation,
  focused: boolean,
): OperationSchemas {
  const { description } = catalog.documentation[operation.id]!;
  const full = {
    operation,
    description,
    parameters: operationParameters(catalog, operation),
    ...(operation.request ? { request: jsonSchema(operation.request) } : {}),
    response: jsonSchema(operation.response),
  };
  // The whole document is an index, and a command's schema is read to write
  // its body: both must fit a shell's output limit. The operation's focused
  // help has the full request prose, and a read's focused schema that of its
  // response.
  if (focused && !full.request) return full;
  const brief = firstSentence(description);
  return {
    ...full,
    description:
      brief === description
        ? description
        : `${brief} More: help?operation=${operation.id}`,
    parameters: full.parameters.map((parameter) => ({
      ...parameter,
      ...(parameter.description
        ? { description: firstSentence(parameter.description) }
        : {}),
    })),
    ...(full.request ? { request: shortenProse(full.request).schema } : {}),
    response:
      !focused || operation.response === catalog.receipt
        ? withoutProse(full.response)
        : shortenProse(full.response).schema,
  };
}

function operationDocument(
  catalog: ApiCatalog,
  { operation, description, parameters, request, response }: OperationSchemas,
  shared: SharedSchemas,
) {
  const method = methodOf(operation);
  const { summary, example } = catalog.documentation[operation.id]!;
  const name = pascal(operation.id);
  return {
    operationId: operation.id,
    summary,
    description,
    // The key and method above already say it when the path has no values.
    ...(example === publicPath(operation)
      ? {}
      : { "x-example-request": { method, path: example } }),
    ...(request
      ? {
          requestBody: {
            required: true,
            content: {
              "application/json": {
                // Callers read a body's or parameter's own keywords directly.
                schema: shared.inline(request, `${name}Request`),
              },
            },
          },
        }
      : {}),
    parameters: parameters.map((parameter) => ({
      ...parameter,
      schema: shared.inline(parameter.schema, parameter.name),
    })),
    responses: {
      [method === "POST" ? 202 : 200]: {
        description:
          operation.response === catalog.receipt && operation.request
            ? "Field descriptions: schema?operation=receipt"
            : "Success",
        content: {
          [["help", "targetHelp"].includes(operation.id)
            ? "text/markdown"
            : "application/json"]: {
            schema: shared.reference(response, `${name}Response`),
          },
        },
      },
      ...Object.fromEntries(
        errorStatuses.map((status) => [
          status,
          { $ref: `#/components/responses/Error${status}` },
        ]),
      ),
    },
  };
}

const schemaReference = (name: string) => ({
  $ref: `#/components/schemas/${name}`,
});

const errorComponents = {
  schemas: {
    ErrorEnvelope: {
      type: "object",
      properties: {
        error: {
          type: "object",
          properties: {
            code: { type: "string" },
            message: { type: "string" },
          },
          required: ["code", "message"],
        },
      },
      required: ["error"],
    },
    /** The hosting security layer can answer first, in its own format. */
    AuthErrorEnvelope: {
      anyOf: [
        schemaReference("ErrorEnvelope"),
        {
          type: "object",
          properties: {
            error: { type: "string" },
            setupRequired: { type: "boolean" },
          },
          required: ["error"],
        },
      ],
    },
  },
  responses: Object.fromEntries(
    errorStatuses.map((status) => [
      `Error${status}`,
      {
        description: briefErrorDescriptions[status],
        content: {
          "application/json": {
            schema: schemaReference(
              status === 401 || status === 403
                ? "AuthErrorEnvelope"
                : "ErrorEnvelope",
            ),
          },
        },
      },
    ]),
  ),
};

/**
 * The OpenAPI document, or one operation's. Every operation can return every
 * error, so each document needs all the error components.
 */
export function buildApiSchema(
  catalog: ApiCatalog,
  { launchBound, operation }: { launchBound: boolean; operation?: string },
) {
  const focused = operation !== undefined;
  const entries = catalog.operations
    .filter((item) => !focused || item.id === operation)
    .map((item) => operationSchemas(catalog, item, focused));
  const shared = new SharedSchemas(catalog.sharedSchemas);
  for (const { operation, request, response, parameters } of entries) {
    if (request) shared.countParts(request);
    shared.count(response);
    if (operation.response === catalog.receipt) shared.pin(response);
    for (const { schema } of parameters) shared.countParts(schema);
  }
  const paths: Record<string, Record<string, unknown>> = {};
  for (const entry of entries) {
    const path = publicPath(entry.operation);
    paths[path] = {
      ...paths[path],
      [methodOf(entry.operation).toLowerCase()]: operationDocument(
        catalog,
        entry,
        shared,
      ),
    };
  }
  return {
    openapi: "3.1.0",
    ...(launchBound ? { security: [{ launchBearer: [] }] } : {}),
    info: {
      title: "YA HTTP API",
      version: catalog.revision,
      ...(focused
        ? {}
        : {
            description:
              "Unstable v0: incompatible changes are permitted. This index shortens descriptions and omits those of response fields. schema?operation=<id> and help?operation=<id> have the full text.",
          }),
    },
    paths,
    components: {
      ...(launchBound
        ? {
            securitySchemes: {
              launchBearer: {
                type: "http",
                scheme: "bearer",
                ...(focused
                  ? {}
                  : {
                      description:
                        "Launch-scoped header from AGENT_YA_V0_AUTHORIZATION. Required for every request on the dedicated agent listener, including help/schema. Never use the desktop master credential.",
                    }),
              },
            },
          }
        : {}),
      schemas: { ...errorComponents.schemas, ...shared.components },
      responses: errorComponents.responses,
    },
  };
}
