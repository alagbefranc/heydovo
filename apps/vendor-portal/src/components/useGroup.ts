"use client";

import { useEffect, useState } from "react";

import { post } from "../lib/client";
import type { Lang } from "../lib/i18n";
import { justApplied } from "../lib/just-applied";
import { type Group, groupOf, readApplication, readStanding, recallGroup } from "../lib/setup";
import { type VendorStatus, readVendor } from "../lib/vendor";

interface GroupState {
  ready: boolean;
  failed: boolean;
  group: Group | undefined;
  isOwner: boolean;
  status: VendorStatus;
}

const NOT_READY = { ready: false, group: undefined, isOwner: false, status: "applied" } as const;

/**
 * Who is opening a Get started step after the first, and their answer to "What do you do?"
 * (D-206): the store's category when the token carries the store, else the answer this browser
 * kept at step 1 for an applicant. A sign-in with no application is sent to step 1 (nothing here
 * can be saved without one); a 401 is the session over; when neither call says where the sign-in
 * stands, `failed`, and the page shows no form. `isOwner` and `status` are for the step only the
 * owner of a store that is not over may take (whoever applied is its owner). Display only: the
 * services check everything again.
 */
export function useGroup(lang: Lang): GroupState {
  const [state, setState] = useState<GroupState>({ ...NOT_READY, failed: false });
  useEffect(() => {
    const kept = recallGroup(window.localStorage);
    void readStanding(post, () => justApplied(window.sessionStorage)).then((standing) => {
      if (standing.kind === "ended") window.location.assign(`/${lang}/sign-in?r=ended`);
      else if (standing.kind === "none") window.location.replace(`/${lang}/setup/business`);
      else if (standing.kind === "failed") setState({ ...NOT_READY, failed: true });
      else {
        const store = standing.kind === "store" ? readVendor(standing.body) : undefined;
        const source = standing.kind === "store" ? store : readApplication(standing.body);
        setState({
          ready: true,
          failed: false,
          group: (store === undefined ? undefined : groupOf(store.categories)) ?? kept,
          isOwner: standing.kind === "application" || standing.isOwner,
          status: source !== undefined && "status" in source ? source.status : "applied",
        });
      }
    });
  }, [lang]);
  return state;
}
