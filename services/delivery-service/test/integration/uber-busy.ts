/**
 * Uber's own "all couriers are currently busy" answer to a quote (D-137): the one provider-side
 * condition under which the real Uber suite is skipped with that reason, even in CI. Any other
 * answer, error or failure still runs the suite and fails it as before.
 */
export function couriersBusy(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    (body as { code?: unknown }).code === "address_undeliverable_limited_couriers"
  );
}
