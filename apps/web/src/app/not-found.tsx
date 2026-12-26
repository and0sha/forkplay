import Link from "next/link";
import { Compass, GitFork } from "lucide-react";

export default function NotFoundPage() {
  return (
    <div className="mx-auto max-w-xl py-12">
      <div className="hw-plate space-y-5 p-8 text-center">
        <span className="hw-rivet pointer-events-none left-2.5 top-2.5" aria-hidden="true" />
        <span className="hw-rivet pointer-events-none right-2.5 top-2.5" aria-hidden="true" />
        <span className="hw-rivet pointer-events-none bottom-2.5 left-2.5" aria-hidden="true" />
        <span className="hw-rivet pointer-events-none bottom-2.5 right-2.5" aria-hidden="true" />

        <div className="hw-lcd mx-auto max-w-xs px-4 py-3 font-mono">
          <div className="text-[10px] font-bold uppercase tracking-widest text-[#1f422c]">
            CARTRIDGE SLOT EMPTY
          </div>
          <div className="mt-1 text-3xl font-bold text-[#112418]">ERR 404</div>
        </div>

        <div className="space-y-2">
          <h1 className="text-2xl font-bold text-[#181a1d]">Page Not Found</h1>
          <p className="text-sm text-[#45494f]">
            The requested game cartridge, route, or resource does not exist on this deck.
          </p>
        </div>

        <div className="flex flex-wrap justify-center gap-3 pt-2">
          <Link
            href="/"
            className="hw-btn-orange inline-flex min-h-10 items-center gap-2 rounded-lg px-4 py-2 font-mono text-xs font-bold uppercase"
          >
            <Compass className="h-4 w-4" aria-hidden="true" />
            Explore
          </Link>
          <Link
            href="/publish"
            className="hw-btn-dark inline-flex min-h-10 items-center gap-2 rounded-lg px-4 py-2 font-mono text-xs font-bold uppercase"
          >
            <GitFork className="h-4 w-4 text-[#ffd400]" aria-hidden="true" />
            Publish
          </Link>
        </div>
      </div>
    </div>
  );
}
