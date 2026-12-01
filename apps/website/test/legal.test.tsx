import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { LegalPage } from "../src/components/legal/LegalPage";
import { assertLaunchReady, launchBlockers } from "../src/config/launch";
import {
  LEGAL_DOCUMENTS,
  type LegalDocument,
  type LegalText,
  isApproved,
  legalBlockers,
  legalDocument,
  legalTextProblems,
  pending,
} from "../src/content/legal";
import { parseInline, parseLegalMarkdown } from "../src/lib/legal-markdown";
import { legalMetadata } from "../src/lib/seo";

vi.mock("next/font/local", () => ({
  default: () => ({ className: "font", variable: "font-variable", style: {} }),
}));

const text = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

/** A made-up approved text, for the template (never real terms). */
const APPROVED: LegalText = {
  title: "Example Terms",
  version: "2027-01-15",
  effectiveDate: "2027-01-15",
  lastUpdated: "2027-01-02",
  body: [
    "An introduction.",
    "",
    "### 1. First",
    "",
    "- One **bold** point.",
    "",
    "### 2. Second",
    "",
    "| A | B |",
    "| --- | --- |",
    "| 1 | 2 |",
  ].join("\n"),
};

function withText(doc: LegalDocument, en: LegalText, fr: LegalText = en): LegalDocument {
  return { ...doc, text: { en, fr } };
}

const TERMS = legalDocument("terms");

describe("no legal draft is in the repository (the owner, 2026-12-01)", () => {
  const dir = fileURLToPath(new URL("../src/content/legal/", import.meta.url));
  const files = readdirSync(dir).filter((f) => f.endsWith(".ts") || f.endsWith(".tsx"));

  it.each(files)("src/content/legal/%s has no open points and no draft prose", (file) => {
    const source = readFileSync(`${dir}${file}`, "utf8");
    expect(source).not.toMatch(/\[(OWNER|LAWYER|ACCOUNTANT)/);
    // A placeholder module is short; a body of draft text is not.
    expect(source.length).toBeLessThan(8_000);
    for (const literal of source.match(/`[^`]*`/g) ?? []) expect(literal.length).toBeLessThan(400);
  });

  it("every document is pending, with an empty body in both languages, until approved text arrives", () => {
    for (const doc of LEGAL_DOCUMENTS) {
      for (const lang of ["en", "fr"] as const) {
        const t = doc.text[lang];
        expect(t.body.length, `${doc.slug} ${lang}`).toBeLessThanOrEqual(200);
        if (!isApproved(t)) expect(t.body).toBe("");
      }
    }
  });
});

describe("the launch gate for legal pages (approved text only in production, D-066)", () => {
  it("passes an approved text", () => {
    expect(legalTextProblems(APPROVED)).toEqual([]);
    expect(legalBlockers([withText(TERMS, APPROVED)])).toEqual([]);
  });

  it.each([
    ["no text", null, "no text"],
    ["an empty body", { ...APPROVED, body: "  \n" }, "no approved text"],
    ["no effective date", { ...APPROVED, effectiveDate: null }, "no effective date"],
    [
      "a malformed effective date",
      { ...APPROVED, effectiveDate: "15/01/2027" },
      "no effective date",
    ],
    ["version draft", { ...APPROVED, version: "draft" }, 'version is "draft"'],
    ["version Draft", { ...APPROVED, version: "Draft" }, 'version is "Draft"'],
    ["version pending", { ...APPROVED, version: "pending" }, 'version is "pending"'],
    ["an empty version", { ...APPROVED, version: "" }, 'version is ""'],
    ["a version over 20 characters", { ...APPROVED, version: "v".repeat(21) }, "version longer"],
    [
      "an OWNER mark",
      { ...APPROVED, body: `${APPROVED.body}\n[OWNER: legal name]` },
      "open points",
    ],
    ["a LAWYER mark", { ...APPROVED, body: "Text [LAWYER and OWNER: law]" }, "open points"],
    ["an ACCOUNTANT mark", { ...APPROVED, body: "Tax [ACCOUNTANT: rates]" }, "open points"],
    ["a pending text", pending("Terms"), "no approved text"],
  ] as const)("blocks %s", (_name, t, problem) => {
    expect(legalTextProblems(t).join("; ")).toContain(problem);
  });

  it("blocks a page whose French is not approved, even when the English is", () => {
    const blockers = legalBlockers([withText(TERMS, APPROVED, pending("Conditions"))]);
    expect(blockers).toHaveLength(1);
    expect(blockers[0]).toMatch(/^legal page not approved: terms \(fr\): /);
  });

  it("lists every page today, and production refuses to build", () => {
    const blockers = legalBlockers();
    expect(blockers).toHaveLength(8);
    for (const b of blockers) expect(launchBlockers()).toContain(b);
    expect(() => {
      assertLaunchReady("production");
    }).toThrow(/legal page not approved: terms \(en\)/);
  });
});

describe("the legal Markdown subset (for approved text)", () => {
  it("reads numbered sections as stable ids, and the text before them as the introduction", () => {
    const tree = parseLegalMarkdown(
      "Intro line one\nstill the intro.\n\n### 1. Who we are\n\nText.\n\n### 12. Contact\n\nMore.\n",
    );
    expect(tree.intro).toEqual([
      { kind: "paragraph", content: [{ kind: "text", text: "Intro line one still the intro." }] },
    ]);
    expect(tree.sections.map((s) => [s.number, s.id, s.title])).toEqual([
      [1, "section-1", "Who we are"],
      [12, "section-12", "Contact"],
    ]);
  });

  it("reads nested lists, ordered lists under bullets, and tables", () => {
    const tree = parseLegalMarkdown(
      [
        "### 1. Fees",
        "- **Service fee:** $2.50 per order.",
        "- Choose one:",
        "  1. first;",
        "  2. second.",
        "- Last.",
        "",
        "| Who | Where |",
        "| --- | --- |",
        "| A | B |",
      ].join("\n"),
    );
    const [list, table] = tree.sections[0]?.blocks ?? [];
    if (list?.kind !== "list") throw new Error("no list");
    expect(list.items).toHaveLength(3);
    expect(list.items[0]?.content).toEqual([
      { kind: "strong", text: "Service fee:" },
      { kind: "text", text: " $2.50 per order." },
    ]);
    expect(list.items[1]?.children[0]).toMatchObject({ kind: "list", ordered: true });
    expect(table).toMatchObject({ kind: "table" });
  });

  it("leaves every other character as text (no markup, no links)", () => {
    expect(parseInline("<b>x</b> & [x](http://e.vil) [to be set]")).toEqual([
      { kind: "text", text: "<b>x</b> & [x](http://e.vil) [to be set]" },
    ]);
  });
});

describe.each(LEGAL_DOCUMENTS.map((d) => [d.slug, d] as const))(
  "/%s while pending",
  (_slug, doc) => {
    it.each(["en", "fr"] as const)(
      "%s: title, under review, not in effect, banner, contact, noindex",
      (lang) => {
        const html = renderToStaticMarkup(<LegalPage doc={doc} lang={lang} />);
        const t = text(html);
        expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
        expect(html).toContain(`>${doc.text[lang].title}</h1>`);
        if (lang === "en") {
          expect(t).toContain("Version Under legal review Effective Not in effect");
          expect(t).toContain("DRAFT, not in effect");
          expect(t).toContain(
            "The approved text, with its version and effective date, will appear here",
          );
        } else {
          expect(t).toContain("Version En cours de revue juridique En vigueur le Pas en vigueur");
          expect(t).toContain("ÉBAUCHE, pas en vigueur");
          expect(t).toContain(
            "Le texte approuvé, avec sa version et sa date d’entrée en vigueur, sera publié ici",
          );
        }
        expect(html).toContain('href="mailto:support@heydovo.com"');
        expect(html).not.toContain("legal__toc");
        expect(html).not.toContain("legal__earlier");
        expect(html).not.toMatch(/\sstyle=/);
        expect(html).not.toContain("<script");
        const meta = legalMetadata(doc, lang);
        expect(meta.robots).toEqual({ index: false, follow: false });
        expect(meta.alternates?.canonical).toBe(`https://www.heydovo.com${doc.paths[lang]}`);
        expect(meta.title).toBe(doc.meta[lang].title);
      },
    );
  },
);

describe("the template with approved text", () => {
  const doc = withText(TERMS, APPROVED);
  const html = renderToStaticMarkup(<LegalPage doc={doc} lang="en" />);

  it("shows the version, effective date and last update, and no banner", () => {
    expect(text(html)).toContain("Version 2027-01-15 Effective 2027-01-15 Last updated 2027-01-02");
    expect(html).not.toContain("legal__draft");
    expect(legalMetadata(doc, "en").robots).toBeUndefined();
  });

  it("numbers the sections as h2 with stable ids, each in the contents", () => {
    for (const id of ["section-1", "section-2"]) {
      expect(html).toContain(`<h2 id="${id}"`);
      expect(html).toContain(`href="#${id}"`);
    }
    expect(html).toContain('role="region" tabindex="0" aria-labelledby="section-2"');
  });

  it("lists earlier versions only when there are some", () => {
    expect(html).not.toContain("Earlier versions");
    const later = withText(TERMS, {
      ...APPROVED,
      earlierVersions: [{ version: "2026-12-20", effectiveDate: "2026-12-20" }],
    });
    const withEarlier = renderToStaticMarkup(<LegalPage doc={later} lang="en" />);
    expect(withEarlier).toContain(
      '<h2 id="legal-earlier-title" class="legal__h2">Earlier versions</h2>',
    );
    expect(text(withEarlier)).toContain("Version 2026-12-20, effective 2026-12-20");
  });
});
