import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import { Theme } from "@astryxdesign/core/theme";
import { heydovoTheme } from "./theme/heydovoTheme";
import "./index.css";
import "./landing.css";
import "./site/site.css";
import { resolve, setLang } from "./site/i18n";
import { PAGES } from "./site/pages";

const route = resolve(location.pathname) ?? { id: "home" as const, lang: "en" as const };
setLang(route.lang);
document.documentElement.lang = route.lang === "fr" ? "fr-CA" : "en-CA";
document.documentElement.dataset.theme = "light";
// Drop the prerendered head tags; React re-hoists its own copies on render.
document.querySelectorAll("head [data-pr], head title").forEach((n) => n.remove());
const Page = PAGES[route.id];

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {/* Mode pinned: Astryx 'system' flips to dark on dark-mode phones. */}
    <Theme theme={heydovoTheme} mode="light">
      <main className="page">
        <Page />
      </main>
    </Theme>
  </StrictMode>,
);
