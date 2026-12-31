/** "Add many at once": what the service and the gateway take (D-221). On their own: the Worker reads one. */

/** packages/contracts IMPORT_MAX_ITEMS: what one list of drafts holds. */
export const MAX_ITEMS = 500;
/** packages/contracts IMPORT_MAX_ROWS: what one call takes. */
export const MAX_ROWS = 100;
/** packages/contracts IMPORT_MAX_OPEN: lists a store may have unfinished. */
export const MAX_OPEN = 10;
/**
 * The longest body of a call with rows, in bytes: the gateway's cap for `addImportRows`. Written
 * only here: the page cuts its calls to it (import-send.ts) and the portal's Worker takes no more
 * (portal-worker.ts), so change it with the gateway's.
 */
export const MAX_ROWS_BYTES = 1_133_536;
