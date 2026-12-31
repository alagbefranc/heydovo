import { type RefObject, useLayoutEffect } from "react";

/**
 * What was typed (or filled in by the phone) before the page's scripts came. A slow phone shows a
 * box seconds before the form behind it is awake: the letters sit in the box, React never hears of
 * them, and the form's first redraw empties the box to match what it knows (D-268). So the form asks
 * the box once, as it wakes and before that redraw. Every box the server draws needs this; one that
 * comes with a later step, or only once something has loaded, was never there to be typed in.
 */
export function useTypedEarly(
  box: RefObject<HTMLInputElement | null>,
  take: (typed: string) => unknown,
): void {
  useLayoutEffect(() => {
    const typed = box.current?.value ?? "";
    if (typed !== "") take(typed);
    // Once, as the page wakes: from then on the box tells the form itself.
  }, []);
}
