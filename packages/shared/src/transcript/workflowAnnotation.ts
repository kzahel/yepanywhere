export interface WorkflowMarker {
  start: number;
  end: number;
  prefix: string;
  title: string;
  kind: "stage" | "activation" | "unresolved" | "start" | "end";
  path?: string;
  schemaRef?: string;
}

export type WorkflowSchemaFiles = Readonly<Record<string, string | null>>;

export interface WorkflowAnnotation {
  markers: WorkflowMarker[];
  toolContext?: WorkflowToolContext;
  outputText?: string;
  /** Starts of independently decoded output blocks; JSON never crosses these. */
  outputBoundaries?: number[];
  parent?: { path: string; title: string };
  view?: "spans" | "matching-lines";
  visibleRanges?: Array<{ start: number; end: number }>;
}

export interface ToolPolicy {
  containsTags: boolean;
  closed?: boolean;
  view?: "spans" | "matching-lines";
  whitelist?: string[];
}

export interface Stage {
  title: string;
  policy: ToolPolicy;
  presentation: { collect: boolean; order: number };
}

export interface Schema {
  id: string;
  title: string;
  root: string;
  stages: Map<string, Stage>;
  inline?: Set<string>;
}

export interface Cursor {
  schema: Schema;
  path: string;
  instance?: string;
}

/** Serializable invocation snapshot, retained across async presentation/replay. */
export interface WorkflowToolContext {
  initial?: Omit<Cursor, "schema"> & {
    schema: Omit<Schema, "stages" | "inline"> & {
      stages: Array<[string, Stage]>;
      inline?: string[];
    };
  };
  schemaFiles?: WorkflowSchemaFiles;
  declarations: Array<[string, string]>;
}
