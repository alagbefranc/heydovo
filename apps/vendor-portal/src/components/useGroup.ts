"use client";

import { useEffect, useState } from "react";

import { post } from "../lib/client";
import type { Lang } from "../lib/i18n";
import { type Group, groupOf, recallGroup } from "../lib/setup";
import { readVendor } from "../lib/vendor";

/**
 * The vendor's answer to "What do you do?" for a Get started wizard, as Landing reads it: the
 * store's category (`getVendor`), else the one this browser kept at step 1 (the token does not
 * carry the store yet), else none (a store's wizard). Display only: the
 * services check everything again. A 401 is the session over.
 */
export function useGroup(lang: Lang): { ready: boolean; group: Group | undefined } {
  const [state, setState] = useState<{ ready: boolean; group: Group | undefined }>({
    ready: false,
    group: undefined,
  });
  useEffect(() => {
    const kept = recallGroup(window.localStorage);
    void post("/api/vendor-service/getVendor").then((answer) => {
      if (answer.status === 401) {
        window.location.assign(`/${lang}/sign-in?r=ended`);
        return;
      }
      const store = answer.ok ? readVendor(answer.body) : undefined;
      setState({
        ready: true,
        group: (store === undefined ? undefined : groupOf(store.categories)) ?? kept,
      });
    });
  }, [lang]);
  return state;
}
