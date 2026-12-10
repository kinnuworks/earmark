"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

export function SiteNav() {
  const path = usePathname();
  const here = (p: string) => (path === p ? "page" : undefined);
  return (
    <header className="em-nav">
      <div className="em-page em-nav__inner">
        <Link href="/" className="em-brand">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M3 6.5h18v11H3z" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
            <path d="M3 6.5l9 6.5 9-6.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
            <circle cx="12" cy="13" r="3" fill="currentColor" />
          </svg>
          Earmark
        </Link>
        <nav className="em-nav__links" aria-label="Main">
          <Link href="/" aria-current={here("/")}>Ask</Link>
          <Link href="/attack" aria-current={here("/attack")}>Break test</Link>
          <Link href="/#for-agents">For agents</Link>
        </nav>
        <div className="em-nav__end">
          <Link href="/#for-agents" className="em-nav__text">x402</Link>
          <Link href="/attack" className="ui-btn ui-btn--ghost">Steal the agent&apos;s key</Link>
        </div>
      </div>
    </header>
  );
}
