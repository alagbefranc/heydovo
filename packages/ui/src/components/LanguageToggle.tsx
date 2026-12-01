import type { ReactNode } from "react";

export type Language = "en" | "fr";

export interface LanguageToggleProps {
  /** The page's language. */
  current: Language;
  /** The same page in each language (research.md §8.1: a plain link to the twin, no redirect). */
  hrefs: Readonly<Record<Language, string>>;
  /** Accessible name of the group, in the page's language ("Language" / "Langue"). */
  label: string;
  className?: string;
}

const OPTIONS: readonly { lang: Language; short: string; name: string; hreflang: string }[] = [
  { lang: "en", short: "EN", name: "English", hreflang: "en-CA" },
  { lang: "fr", short: "FR", name: "Français", hreflang: "fr-CA" },
];

/**
 * EN / FR switch: two plain links, each at least 44 by 44 px. On desktop both show, the current one
 * filled; on phones only the other language shows (the stylesheet hides the current one). Each
 * link's accessible name starts with its visible text (WCAG 2.5.3), then the language's own name.
 */
export function LanguageToggle({
  current,
  hrefs,
  label,
  className,
}: LanguageToggleProps): ReactNode {
  return (
    <nav
      className={className === undefined ? "hd-lang" : `hd-lang ${className}`}
      aria-label={label}
    >
      {OPTIONS.map((option) => {
        const isCurrent = option.lang === current;
        return (
          <a
            key={option.lang}
            className="hd-lang__option"
            href={hrefs[option.lang]}
            lang={option.lang}
            hrefLang={option.hreflang}
            aria-current={isCurrent ? "page" : undefined}
          >
            {option.short}
            <span className="hd-vh"> ({option.name})</span>
          </a>
        );
      })}
    </nav>
  );
}
