import type { Metadata } from "next";
import { Space_Grotesk, JetBrains_Mono } from "next/font/google";
import { getBrandingConfig, getChainConfig } from "@forkplay/shared";
import { Footer } from "@/components/Footer";
import { Providers } from "@/components/Providers";
import { Navbar } from "@/components/Navbar";
import "./globals.css";

const spaceGrotesk = Space_Grotesk({
  subsets: ["latin"],
  variable: "--font-space-grotesk",
  display: "swap",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin", "cyrillic"],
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
          <Footer appName={branding.appName} chainName={chain.name} />
        </Providers>
      </body>
    </html>
  );
}
