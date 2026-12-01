import type { ReactNode } from "react";

import type { Block, Inline, LegalSection, ListBlock } from "../../lib/legal-markdown";

/** Inline text as React nodes: strong, open points (bracketed notes) and plain text, all escaped by React. */
export function InlineText({ content }: { content: readonly Inline[] }): ReactNode {
  return content.map((part, i) => {
    const key = `${String(i)}-${part.kind}`;
    switch (part.kind) {
      case "strong":
        return <strong key={key}>{part.text}</strong>;
      case "note":
        return (
          <mark key={key} className="legal__note">
            {part.text}
          </mark>
        );
      default:
        return part.text;
    }
  });
}

function List({ list }: { list: ListBlock }): ReactNode {
  const Tag = list.ordered ? "ol" : "ul";
  return (
    <Tag className="legal__list">
      {list.items.map((item, i) => (
        <li key={i}>
          <InlineText content={item.content} />
          {item.children.map((child, j) => (
            <List key={j} list={child} />
          ))}
        </li>
      ))}
    </Tag>
  );
}

/**
 * One block. A table sits in a box that scrolls sideways on narrow screens; the box is a labelled,
 * focusable region (named by its section's heading) so a keyboard can scroll it too.
 */
export function LegalBlock({
  block,
  labelledBy,
}: {
  block: Block;
  /** The id of the heading the block belongs to. */
  labelledBy?: string;
}): ReactNode {
  switch (block.kind) {
    case "subheading":
      return <h3 className="legal__h3">{block.title}</h3>;
    case "paragraph":
      return (
        <p>
          <InlineText content={block.content} />
        </p>
      );
    case "list":
      return <List list={block} />;
    case "table":
      return (
        <div
          className="legal__table-wrap"
          role="region"
          tabIndex={0}
          {...(labelledBy === undefined ? {} : { "aria-labelledby": labelledBy })}
        >
          <table className="legal__table">
            <thead>
              <tr>
                {block.header.map((cell, i) => (
                  <th key={i} scope="col">
                    <InlineText content={cell} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => (
                    <td key={c}>
                      <InlineText content={cell} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

/** A numbered section: an h2 with its stable id, then its blocks (research.md §5.3, §8.3). */
export function LegalSectionView({ section }: { section: LegalSection }): ReactNode {
  return (
    <section className="legal__section">
      <h2 id={section.id} className="legal__h2">
        {section.title === "" ? null : (
          <>
            {section.number === null ? null : (
              <span className="legal__num">{`${String(section.number)}.`} </span>
            )}
            {section.title}
          </>
        )}
      </h2>
      {section.blocks.map((block, i) => (
        <LegalBlock key={i} block={block} labelledBy={section.id} />
      ))}
    </section>
  );
}
