"use client";

import { useT } from "@/components/I18nProvider";

export function Footer({ appName, chainName }: { appName: string; chainName: string }) {
  const { dict } = useT();

  return (
    <footer className="mt-6 border-t border-[#bdbdb4] bg-[#e4e4dd] py-5 text-xs text-[#4e5258]">
      <div className="mx-auto flex max-w-[1320px] flex-col gap-3 px-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="inline-flex h-2 w-2 rounded-full bg-[#c93b00]" aria-hidden="true" />
          <span className="font-mono font-bold uppercase tracking-wider text-[#181a1d]">
            {appName}
          </span>
          <span className="text-[#4e5258]">— {dict.footer.tagline}</span>
        </div>
        <div className="flex flex-wrap items-center gap-4 font-mono text-[11px]">
          <span className="rounded border border-[#bdbdb4] bg-[#f2f2ee] px-2 py-0.5 text-[#181a1d]">
            {dict.footer.license}
          </span>
          <span className="text-[#4e5258]">{chainName.toUpperCase()}</span>
        </div>
      </div>
    </footer>
  );
}
