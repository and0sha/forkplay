import type { Metadata } from "next";
import { Space_Grotesk, JetBrains_Mono } from "next/font/google";
import { getBrandingConfig, getChainConfig } from "@forkplay/shared";
import { Providers } from "@/components/Providers";
import { Navbar } from "@/components/Navbar";
import "./globals.css";

const spaceGrotesk = Space_Grotesk({
  subsets: ["latin"],
  variable: "--font-space-grotesk",
  display: "swap",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-jetbrains-mono",
  display: "swap",
});

const branding = getBrandingConfig();
const chain = getChainConfig();

export const metadata: Metadata = {
  title: {
    default: `${branding.appName} — ${branding.tagline}`,
    template: `%s — ${branding.appName}`,
  },
  description:
    "Open-source game patronage, forkable revenue split DAGs, time-delayed open source, and crowdfunded issue-to-PR bounties.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={`${spaceGrotesk.variable} ${jetbrainsMono.variable}`}>
      <head>
        <meta name="color-scheme" content="light" />
      </head>
      <body className="flex min-h-dvh flex-col text-[#181a1d] antialiased">
        <a href="#main-content" className="skip-link visually-hidden">
          Skip to main content
        </a>
        <Providers>
          <Navbar appName={branding.appName} />
          <main
            id="main-content"
            tabIndex={-1}
            className="mx-auto w-full max-w-[1320px] min-w-0 flex-1 px-4 py-6 sm:px-6 sm:py-7"
          >
            {children}
          </main>
          <footer className="mt-6 border-t border-[#bdbdb4] bg-[#e4e4dd] py-5 text-xs text-[#4e5258]">
            <div className="mx-auto flex max-w-[1320px] flex-col gap-3 px-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
              <div className="flex flex-wrap items-center gap-2.5">
                <span
                  className="inline-flex h-2 w-2 rounded-full bg-[#c93b00]"
                  aria-hidden="true"
                />
                <span className="font-mono font-bold uppercase tracking-wider text-[#181a1d]">
                  {branding.appName}
                </span>
                <span className="text-[#4e5258]">— Games, forks &amp; patronage</span>
              </div>
              <div className="flex flex-wrap items-center gap-4 font-mono text-[11px]">
                <span className="rounded border border-[#bdbdb4] bg-[#f2f2ee] px-2 py-0.5 text-[#181a1d]">
                  MIT LICENSE
                </span>
                <span className="text-[#4e5258]">{chain.name.toUpperCase()}</span>
              </div>
            </div>
          </footer>
        </Providers>
      </body>
    </html>
  );
}
