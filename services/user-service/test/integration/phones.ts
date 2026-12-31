/** The test files that make users with a phone number. */
const FILES = ["add-address", "agent-api", "courier-contact", "erasure", "queue-consumer"] as const;

/**
 * Made-up Winnipeg numbers (555 exchange), a thousand for each file. The files share one database,
 * and one may close an account by hand and leave its number on it: another file given that number
 * would get the closed account back.
 */
export function phonesOf(file: (typeof FILES)[number]): () => string {
  let next = FILES.indexOf(file) * 1_000;
  return () => `+1204555${String(next++).padStart(4, "0")}`;
}
