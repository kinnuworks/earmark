import type { Metadata } from "next";
import { Archivo_Black, Hanken_Grotesk, IBM_Plex_Mono } from "next/font/google";
import Script from "next/script";
import { Suspense } from "react";
import "./globals.css";
import "@/styles/design/base.css";
import "@/styles/design/components.css";
import "@/styles/design/theme.css";
import "@/styles/design/app.css";
import { SiteNav } from "@/components/SiteNav";

const fontC = Archivo_Black({ subsets: ["latin"], weight: "400", variable: "--font-c", display: "swap" });
const fontC2 = Hanken_Grotesk({ subsets: ["latin"], variable: "--font-c2", display: "swap" });
const fontM = IBM_Plex_Mono({ subsets: ["latin"], weight: ["400", "500"], variable: "--font-m", display: "swap" });

export const metadata: Metadata = {
  title: "Earmark",
  description: "Each paid question opens its own budget. The agent key holds nothing.",
  openGraph: { images: [{ url: "/og.png", width: 1200, height: 630, alt: "Earmark: agents spend only what was paid for" }] },
  twitter: { card: "summary_large_image", images: ["/og.png"] },
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className={`${fontC.variable} ${fontC2.variable} ${fontM.variable} antialiased`}
      suppressHydrationWarning
    >
      <body>
        <Script src="/design/runtime.js" strategy="beforeInteractive" />
        <Suspense fallback={<header className="em-nav"><div className="em-page em-nav__inner" /></header>}>
          <SiteNav />
        </Suspense>
        <main className="em-main">{children}</main>
      </body>
    </html>
  );
}
