/**
 * An Astryx field's message, under it (`detached`). The placement is there with or without a message:
 * Astryx puts the input in another element for each placement, so when it changes the input is drawn
 * anew, and whoever types in it loses the focus and all but the first key.
 */
export const fieldStatus = (message: string | undefined) => ({
  statusVariant: "detached" as const,
  ...(message === undefined ? {} : { status: { type: "error" as const, message } }),
});
