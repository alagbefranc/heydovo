/** Tokens of Supabase's shape, unsigned: this Worker reads claims and never checks a signature. */

export function jwt(claims: object): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${part({ alg: "ES256" })}.${part(claims)}.c2ln`;
}

export const now = () => Math.floor(Date.now() / 1000);

/** A token of Supabase's shape: `expIn` seconds left, the password given `passwordAgo` seconds ago. */
export function token(
  aal: "aal1" | "aal2",
  sessionId: string,
  {
    expIn = 3_600,
    passwordAgo = 10,
    ...claims
  }: Record<string, unknown> & {
    expIn?: number;
    passwordAgo?: number;
  } = {},
): string {
  return jwt({
    aal,
    exp: now() + expIn,
    session_id: sessionId,
    email: "ada@heydovo.example",
    amr: [{ method: "password", timestamp: now() - passwordAgo }],
    ...claims,
  });
}
