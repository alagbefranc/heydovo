/**
 * The smallest database interface the outbox and consumer helpers need. Each service adapts its
 * own Postgres driver to it (the driver is chosen with the first service), inside its own
 * `withActor` transactions (docs/RLS_POLICIES.md). Values always travel as parameters. JSON for a
 * jsonb column arrives as JSON text: the adapter passes it through as text and must not encode it
 * a second time (some drivers serialise objects for jsonb themselves).
 */
export interface SqlTx {
  query(text: string, params?: readonly unknown[]): Promise<readonly Record<string, unknown>[]>;
}

export interface SqlDb {
  /** Runs `fn` in one transaction: everything it wrote is committed together, or nothing is. */
  transaction<T>(fn: (tx: SqlTx) => Promise<T>): Promise<T>;
}

const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** A schema name is put into SQL text, so it must be a plain identifier we chose, never input. */
export function checkSchemaName(schema: string): string {
  if (!SCHEMA_NAME.test(schema)) throw new Error(`Not a valid schema name: ${schema}`);
  return schema;
}
