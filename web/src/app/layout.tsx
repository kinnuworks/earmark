import type { Metadata } from "next";
import Link from "next/link";
import "./globals.css";

export const metadata: Metadata = {
  title: "Earmark",
  description: "Each paid question opens its own budget. The agent key holds nothing.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className="h-full antialiased">
      <body className="min-h-full">
        <header className="border-b border-zinc-200">
          <nav className="mx-auto flex max-w-3xl items-center gap-6 px-4 py-3 text-sm">
            <Link href="/" className="font-semibold">
              Earmark
            </Link>
            <Link href="/" className="underline-offset-4 hover:underline">
              Ask
            </Link>
            <Link href="/attack" className="underline-offset-4 hover:underline">
              Break test
            </Link>
          </nav>
        </header>
        <main className="mx-auto max-w-3xl px-4 py-8">{children}</main>
      </body>
    </html>
  );
}
