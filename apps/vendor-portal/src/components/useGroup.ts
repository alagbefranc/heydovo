"use client";

import { useEffect, useState } from "react";

import { post } from "../lib/client";
import type { Lang } from "../lib/i18n";
import { justApplied } from "../lib/just-applied";
import { type Group, groupOf, readStanding, recallGroup } from "../lib/setup";
import { readVendor } from "../lib/vendor";

/**
 * Who is opening a Get started step after the first, and their answer to "What do you do?"
 * (D-206): the store's category when the token carries the store, else the answer this browser
 * kept at step 1 for an applicant. A sign-in with no application is sent to step 1 (nothing here
 * can be saved without one); a 401 is the session over; when neither call says where the sign-in
 * stands, `failed`, and the page shows no form. Display only: the services check everything again.
 */
export function useGroup(lang: Lang): {
  ready: boolean;
  failed: boolean;
  group: Group | undefined;
} {
  const [state, setState] = useState<{ ready: boolean; failed: boolean; group: Group | undefined }>(
    { ready: false, failed: false, group: undefined },
  );
  useEffect(() => {
    const kept = recallGroup(window.localStorage);
    void readStanding(post, () => justApplied(window.sessionStorage)).then((standing) => {
      if (standing.kind === "ended") window.location.assign(`/${lang}/sign-in?r=ended`);
      else if (standing.kind === "none") window.location.replace(`/${lang}/setup/business`);
      else if (standing.kind === "failed")
        setState({ ready: false, failed: true, group: undefined });
      else {
        const store = standing.kind === "store" ? readVendor(standing.body) : undefined;
        setState({
          ready: true,
          failed: false,
          group: (store === undefined ? undefined : groupOf(store.categories)) ?? kept,
        });
      }
    });
  }, [lang]);
  return state;
}
