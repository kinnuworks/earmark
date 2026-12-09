import { Fragment } from "react";
import { parseMarkdown, type Inline } from "@/lib/markdown";

function Inlines({ items }: { items: Inline[] }) {
  return (
    <>
      {items.map((n, i) => {
        switch (n.t) {
          case "text":
            return <Fragment key={i}>{n.v}</Fragment>;
          case "strong":
            return <strong key={i}><Inlines items={n.c} /></strong>;
          case "em":
            return <em key={i}><Inlines items={n.c} /></em>;
          case "code":
            return <code key={i} className="mono">{n.v}</code>;
          case "link":
            return (
              <a key={i} href={n.href} target="_blank" rel="noreferrer noopener" className="text-blue-700 underline">
                <Inlines items={n.c} />
              </a>
            );
        }
      })}
    </>
  );
}

/** The model's answer as safe markdown: every piece is a React text node, never raw HTML. */
export function Markdown({ text, className }: { text: string; className?: string }) {
  return (
    <div className={`space-y-2 ${className ?? ""}`} data-testid="markdown">
      {parseMarkdown(text).map((b, i) => {
        if (b.t === "p") {
          return (
            <p key={i}>
              {b.lines.map((l, j) => (
                <Fragment key={j}>
                  {j > 0 && <br />}
                  <Inlines items={l} />
                </Fragment>
              ))}
            </p>
          );
        }
        const List = b.t === "ul" ? "ul" : "ol";
        return (
          <List key={i} className={`${b.t === "ul" ? "list-disc" : "list-decimal"} pl-5`}>
            {b.items.map((it, j) => (
              <li key={j}><Inlines items={it} /></li>
            ))}
          </List>
        );
      })}
    </div>
  );
}
