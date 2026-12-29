"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import {
  Bell,
  Coins,
  Github,
  GitFork,
  LogOut,
  Menu,
  Send,
  UserCheck,
  Volume2,
  VolumeX,
  Wallet,
} from "lucide-react";
import { useAccount, useConnect, useDisconnect, useSignMessage, useWriteContract } from "wagmi";
import { mockUsdcAbi } from "@forkplay/shared";
import { api } from "@/lib/api";
import { syncDesktopAuth } from "@/lib/desktop-bridge";
import { DEV_ACCOUNT_PRESETS } from "@/lib/wagmi";
import { cn, formatUsdc, shortenAddress, shortenTonAddress } from "@/lib/utils";
import { isSfxEnabled, playKeyClick, playSwitchFlip, setSfxEnabled } from "@/lib/sfx";
import { DialogModal } from "@/components/DialogModal";
import { useT } from "@/components/I18nProvider";
import { useAuth } from "@/components/Providers";
import { useTelegramWallet } from "@/components/TelegramWalletProvider";

interface NavbarProps {
  appName: string;
}

export function Navbar({ appName }: NavbarProps) {
  const pathname = usePathname();
  const { locale, cycleLocale, dict } = useT();
  const navLinks = [
    { href: "/", label: dict.nav.discover },
    { href: "/bounties", label: dict.nav.bounties },
    { href: "/curations", label: dict.nav.curations },
    { href: "/governance/provenance", label: dict.nav.provenance },
    { href: "/publish", label: dict.nav.publish },
    { href: "/dashboard/payouts", label: dict.nav.payouts },
    { href: "/wallet", label: dict.nav.wallet },
  ];
  const {
    user,
    unreadCount,
    contracts,
    features,
    targetChainId,
    claimableBaseUnits,
    claimableUsdc,
    bountyClaimableBaseUnits,
    bountyClaimableUsdc,
    usdcBalanceFormatted,
    authModalOpen,
    openAuthModal,
    closeAuthModal,
    refreshUser,
    refreshChainBalances,
  } = useAuth();

  const { address, isConnected, chainId } = useAccount();
  const { connectAsync, connectors } = useConnect();
  const { disconnect } = useDisconnect();
  const { signMessageAsync } = useSignMessage();
  const { writeContractAsync } = useWriteContract();
  const {
    connected: tgConnected,
    tonAddress,
    telegramUsername,
    busy: tgBusy,
    error: tgError,
    connectTonWallet,
    connectDemoWallet,
    disconnectTonWallet,
  } = useTelegramWallet();

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [sfxOn, setSfxOn] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [displayNameInput, setDisplayNameInput] = useState("");

  useEffect(() => {
    setSfxOn(isSfxEnabled());
  }, []);

  useEffect(() => {
    setMobileMenuOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMobileMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [mobileMenuOpen]);

  const isActive = (href: string) => {
    if (href === "/") return pathname === "/";
    return pathname.startsWith(href);
  };

  function handleToggleSfx() {
    const next = !sfxOn;
    setSfxOn(next);
    setSfxEnabled(next);
    playSwitchFlip(next);
  }

  async function handleDevLogin(walletAddress: string, handle: string, label: string) {
    setBusyAction(`dev:${handle}`);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await api.devLogin({ walletAddress, handle });
      await refreshUser();
      setStatusMessage(`Signed in as ${label}`);
      closeAuthModal();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Sign-in failed");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSiweLogin() {
    setBusyAction("siwe");
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      let targetAddress = address;
      if (!targetAddress) {
        const injectedConnector = connectors[0];
        if (!injectedConnector) {
          throw new Error(
            "No browser wallet detected. Install MetaMask or another Web3 wallet extension.",
          );
        }
        const connected = await connectAsync({ connector: injectedConnector });
        targetAddress = connected.accounts[0];
      }
      if (!targetAddress) {
        throw new Error("Wallet returned no address.");
      }
      const { nonce, issuedAt } = await api.siweNonce();
      const domain = typeof window !== "undefined" ? window.location.host : "localhost:3000";
      const uri = typeof window !== "undefined" ? window.location.origin : "http://localhost:3000";
      const message = [
        `${domain} wants you to sign in with your Ethereum account:`,
        targetAddress,
        "",
        `Sign in to ${appName} with Ethereum`,
        "",
        `URI: ${uri}`,
        `Version: 1`,
        `Chain ID: ${chainId ?? targetChainId}`,
        `Nonce: ${nonce}`,
        `Issued At: ${issuedAt}`,
      ].join("\n");
      const signature = await signMessageAsync({ message });
      await api.siweVerify({ message, signature });
      await refreshUser();
      setStatusMessage(`Signed in (${shortenAddress(targetAddress)})`);
      closeAuthModal();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Wallet sign-in failed");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleMintFaucet() {
    const target = address ?? user?.walletAddress;
    if (!target) {
      setErrorMessage("Connect a wallet first.");
      return;
    }
    setBusyAction("mint");
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await writeContractAsync({
        address: contracts.mockUsdc,
        abi: mockUsdcAbi,
        functionName: "mint",
        args: [target as `0x${string}`, 1_000_000_000n],
      });
      refreshChainBalances();
      setStatusMessage("Added 1,000 test USDC.");
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Faucet mint failed");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleUpdateProfile(e: React.FormEvent) {
    e.preventDefault();
    if (!displayNameInput.trim()) return;
    setBusyAction("profile");
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await api.updateMe({
        displayName: displayNameInput.trim(),
      });
      await refreshUser();
      setStatusMessage("Profile updated.");
      setDisplayNameInput("");
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to update profile");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleLogout() {
    setBusyAction("logout");
    setErrorMessage(null);
    try {
      await api.logout();
      await syncDesktopAuth(false);
      if (isConnected) disconnect();
      await refreshUser();
      setStatusMessage("Signed out.");
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Sign-out failed");
    } finally {
      setBusyAction(null);
    }
  }

  const totalClaimableUsdc =
    claimableBaseUnits + bountyClaimableBaseUnits > 0n
      ? formatUsdc(claimableBaseUnits + bountyClaimableBaseUnits, 2, locale)
      : null;

  const showFaucet = features.devAuthEnabled && (chainId ?? targetChainId) === 31337 && isConnected;

  const activeDemoTelegramHandle = (() => {
    if (user?.telegramUsername) return user.telegramUsername;
    const login = user?.githubLogin?.toLowerCase() ?? "";
    if (login.includes("sol")) return "sol_ton";
    if (login.includes("kevin")) return "kevin_ton";
    if (login.includes("daniel")) return "daniel_ton";
    return "nora_ton";
  })();

  return (
    <>
      <header className="sticky top-0 z-40 border-b border-[#b7b7ae] bg-[#ecece7]/95 shadow-[0_2px_10px_rgba(24,26,29,0.06)] backdrop-blur-md">
        <div className="mx-auto flex max-w-[1320px] items-center justify-between gap-1.5 px-2.5 py-2.5 sm:gap-3 sm:px-6 sm:py-3">
          {/* Left: Machined Brand Nameplate */}
          <Link
            href="/"
            onClick={playKeyClick}
            className="group flex shrink-0 items-center gap-2 rounded-xl border border-[#b9b9b0] bg-gradient-to-b from-[#f5f5f2] to-[#e6e6df] px-2 py-1 shadow-[inset_0_1px_0_rgba(255,255,255,0.9),0_1px_2px_rgba(24,26,29,0.08)] transition hover:border-[#c93b00] sm:gap-2.5 sm:px-3 sm:py-1.5"
          >
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-[#1d2024] text-[#ff681a] shadow-[inset_0_1px_2px_rgba(0,0,0,0.6)] transition-transform duration-150 group-hover:scale-105 sm:h-8 sm:w-8">
              <GitFork className="h-4 w-4 stroke-[2.5]" aria-hidden="true" />
            </span>
            <div className="flex items-center gap-2.5">
              <span className="text-sm font-bold tracking-[0.04em] text-[#181a1d] sm:text-lg sm:tracking-[0.06em]">
                {appName.toUpperCase()}
              </span>
              <span className="hidden border-l border-[#c6c6bd] pl-2.5 font-mono text-[9px] leading-tight text-[#4e5258] xl:block">
                GAME DECK
                <br />
                v2.0
              </span>
            </div>
          </Link>

          {/* Center: Physical Machined Aluminum Pill Buttons */}
          <nav aria-label="Primary" className="hidden min-w-0 lg:block">
            <ul className="flex items-center gap-0.5 xl:gap-1.5">
              {navLinks.map((item) => {
                const active = isActive(item.href);
                return (
                  <li key={item.href}>
                    <Link
                      href={item.href}
                      onClick={playKeyClick}
                      aria-current={active ? "page" : undefined}
                      data-active={active ? "true" : undefined}
                      className={cn(
                        "hw-btn-pill inline-flex items-center gap-1 whitespace-nowrap rounded-full px-1.5 py-1.5 font-mono text-[10px] font-bold tracking-[0.03em] xl:gap-1.5 xl:px-3 xl:text-[11px] xl:tracking-[0.06em]",
                        active && "border-[#a33000] text-[#a33000]",
                      )}
                    >
                      <span
                        className={cn(
                          "h-1.5 w-1.5 shrink-0 rounded-full",
                          active ? "bg-[#c93b00] shadow-[0_0_5px_#ff5500]" : "bg-[#9c9c92]",
                        )}
                        aria-hidden="true"
                      />
                      <span>{item.label}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>

          {/* Right: Locale + Claimable + Bell + Account Pill + Physical SFX Toggle */}
          <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
            {totalClaimableUsdc ? (
              <Link
                href="/dashboard/payouts"
                onClick={playKeyClick}
                className="hw-lcd hidden items-center gap-1.5 whitespace-nowrap px-2.5 py-1.5 font-mono text-[11px] font-bold text-[#112418] transition hover:brightness-95 xl:inline-flex"
                title="Claimable balance"
              >
                <Coins className="h-3.5 w-3.5 text-[#0b6b49]" aria-hidden="true" />
                <span>CLAIM {totalClaimableUsdc}</span>
              </Link>
            ) : null}

            <button
              type="button"
              data-testid="locale-switcher"
              onClick={() => {
                playKeyClick();
                cycleLocale();
              }}
              aria-label={`Language: ${locale.toUpperCase()} (switch)`}
              title="Switch language (EN / RU / JA)"
              className="hw-btn-pill inline-flex min-h-8 items-center justify-center rounded-full px-2 py-1 font-mono text-[10px] font-bold uppercase tracking-wider text-[#181a1d] sm:min-h-9 sm:px-2.5"
            >
              {locale.toUpperCase()}
            </button>

            <Link
              href="/notifications"
              onClick={playKeyClick}
              aria-label={`Notifications (${unreadCount} unread)`}
              className={cn(
                "hw-btn-pill relative inline-flex min-h-8 min-w-8 items-center justify-center rounded-full text-[#181a1d] sm:min-h-10 sm:min-w-10",
                pathname.startsWith("/notifications") && "border-[#a33000]",
              )}
            >
              <Bell className="h-4 w-4" aria-hidden="true" />
              {unreadCount > 0 ? (
                <span className="absolute -right-1 -top-1 inline-flex min-w-5 items-center justify-center rounded-full bg-[#c93b00] px-1.5 py-0.5 font-mono text-[10px] font-bold text-white shadow">
                  {unreadCount > 99 ? "99+" : unreadCount}
                </span>
              ) : null}
            </Link>

            <button
              type="button"
              onClick={() => {
                playKeyClick();
                setErrorMessage(null);
                setStatusMessage(null);
                openAuthModal();
              }}
              className={cn(
                "inline-flex min-h-8 items-center gap-1 whitespace-nowrap rounded-full px-2 py-1 font-mono text-[10px] font-bold tracking-wide sm:min-h-10 sm:gap-2 sm:px-3 sm:py-1.5 sm:text-xs xl:px-4",
                user ? "hw-btn-yellow" : "hw-btn-orange",
              )}
            >
              <Wallet className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              {user ? (
                <span className="flex items-center gap-1.5">
                  {user.walletAddress ? <span>{shortenAddress(user.walletAddress, 3)}</span> : null}
                  <span className="hidden opacity-60 sm:inline">{"//"}</span>
                  <span className="hidden max-w-20 truncate uppercase xl:inline">
                    {user.githubLogin || user.displayName}
                  </span>
                </span>
              ) : (
                <span>{dict.nav.signIn}</span>
              )}
            </button>

            {/* Physical Teenage Engineering style mechanical SFX switch */}
            <button
              type="button"
              role="switch"
              aria-checked={sfxOn}
              aria-label={
                sfxOn ? "Mute mechanical sound effects" : "Enable mechanical sound effects"
              }
              title={sfxOn ? "Hardware clicks: ON" : "Hardware clicks: OFF"}
              onClick={handleToggleSfx}
              className="hidden shrink-0 items-center gap-1.5 rounded-full border border-[#bdbdb4] bg-[#e5e5de] py-1 pl-2 pr-1 sm:inline-flex"
            >
              {sfxOn ? (
                <Volume2 className="h-3.5 w-3.5 text-[#181a1d]" aria-hidden="true" />
              ) : (
                <VolumeX className="h-3.5 w-3.5 text-[#4e5258]" aria-hidden="true" />
              )}
              <span className="hw-switch pointer-events-none" aria-hidden="true">
                <span
                  className="hw-switch-knob"
                  style={{ transform: sfxOn ? "translateX(22px)" : "translateX(0px)" }}
                />
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                playKeyClick();
                setMobileMenuOpen((v) => !v);
              }}
              aria-expanded={mobileMenuOpen}
              aria-controls="mobile-nav-drawer"
              aria-label="Toggle navigation menu"
              className="hw-btn-pill inline-flex min-h-8 min-w-8 items-center justify-center rounded-lg text-[#181a1d] sm:min-h-10 sm:min-w-10 lg:hidden"
            >
              <Menu className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>
        </div>

        {mobileMenuOpen ? (
          <nav
            id="mobile-nav-drawer"
            aria-label="Mobile"
            className="border-t border-[#bdbdb4] bg-[#e6e6df] px-4 py-3 lg:hidden"
          >
            <ul className="grid grid-cols-2 gap-2">
              {navLinks.map((item) => {
                const active = isActive(item.href);
                return (
                  <li key={item.href}>
                    <Link
                      href={item.href}
                      aria-current={active ? "page" : undefined}
                      onClick={() => {
                        playKeyClick();
                        setMobileMenuOpen(false);
                      }}
                      data-active={active ? "true" : undefined}
                      className="hw-btn-pill flex items-center justify-center gap-1.5 rounded-full px-3 py-2 font-mono text-xs font-bold"
                    >
                      {item.label}
                    </Link>
                  </li>
                );
              })}
            </ul>

            {totalClaimableUsdc ? (
              <Link
                href="/dashboard/payouts"
                onClick={() => {
                  playKeyClick();
                  setMobileMenuOpen(false);
                }}
                className="hw-lcd mt-3 flex min-h-9 items-center justify-center gap-1.5 px-3 py-1.5 font-mono text-xs font-bold text-[#112418]"
              >
                <Coins className="h-3.5 w-3.5 text-[#0b6b49]" aria-hidden="true" />
                <span>
                  {dict.payouts.claimable}: {totalClaimableUsdc}
                </span>
              </Link>
            ) : null}

            <div className="mt-3 flex items-center justify-between border-t border-[#c9c9c0] pt-3 sm:hidden">
              <span className="font-mono text-xs font-bold uppercase text-[#45494f]">
                Hardware Click SFX
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={sfxOn}
                aria-label={
                  sfxOn ? "Mute mechanical sound effects" : "Enable mechanical sound effects"
                }
                onClick={handleToggleSfx}
                className="inline-flex items-center gap-2 rounded-full border border-[#bdbdb4] bg-[#f4f4f0] py-1 pl-2.5 pr-1"
              >
                <span className="font-mono text-[11px] font-bold text-[#181a1d]">
                  {sfxOn ? "ON" : "OFF"}
                </span>
                <span className="hw-switch pointer-events-none" aria-hidden="true">
                  <span
                    className="hw-switch-knob"
                    style={{ transform: sfxOn ? "translateX(22px)" : "translateX(0px)" }}
                  />
                </span>
              </button>
            </div>
          </nav>
        ) : null}
      </header>

      {/* Account modal rendered outside <header> landmark for clean A11y semantics */}
      <DialogModal
        open={authModalOpen}
        onClose={closeAuthModal}
        title={dict.account.title}
        subtitle={
          features.devAuthEnabled
            ? `${dict.account.walletSection} · ${dict.account.telegramSection} · ${dict.account.testAccounts}`
            : `${dict.account.walletSection} · ${dict.account.telegramSection}`
        }
      >
        <div className="space-y-5">
          {errorMessage ? (
            <div
              role="alert"
              className="rounded-lg border border-[#d67a8a] bg-[#fde2e6] px-3.5 py-2.5 text-sm font-medium text-[#841426]"
            >
              {errorMessage}
            </div>
          ) : null}
          {statusMessage ? (
            <div
              role="status"
              aria-live="polite"
              className="hw-lcd px-3.5 py-2.5 text-sm font-semibold text-[#112418]"
            >
              {statusMessage}
            </div>
          ) : null}

          {user ? (
            <div className="hw-well p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-bold text-[#181a1d]">{user.displayName}</p>
                  <p className="truncate font-mono text-xs text-[#45494f]">
                    {user.walletAddress ?? dict.account.notLinked}
                    {user.githubLogin ? ` · @${user.githubLogin}` : ""}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-1.5 font-mono text-[10px] font-bold uppercase">
                    {user.isVerifiedCreator ? (
                      <span className="rounded border border-[#78a68a] bg-[#d4e8da] px-2 py-0.5 text-[#114429]">
                        Creator
                      </span>
                    ) : null}
                    {user.isVerifiedCurator ? (
                      <span className="rounded border border-[#7cb0c4] bg-[#d7edf5] px-2 py-0.5 text-[#094359]">
                        Curator
                      </span>
                    ) : null}
                    {user.isModerator ? (
                      <span className="rounded border border-[#c9a32a] bg-[#fff1b8] px-2 py-0.5 text-[#5c3d00]">
                        Moderator
                      </span>
                    ) : null}
                  </div>
                </div>
                <div className="hw-lcd shrink-0 px-3 py-2 text-right font-mono text-xs">
                  <div>
                    {dict.payouts.balance}: {formatUsdc(usdcBalanceFormatted, 2, locale)}
                  </div>
                  <div className="font-bold">
                    {dict.payouts.claimable}: {formatUsdc(claimableUsdc, 2, locale)}
                  </div>
                  {bountyClaimableBaseUnits > 0n ? (
                    <div className="font-bold text-[#0b6b49]">
                      {dict.bounties.title}: {formatUsdc(bountyClaimableUsdc, 2, locale)}
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="mt-3 flex flex-wrap gap-2">
                {user.githubLogin ? (
                  <Link
                    href={`/creators/${encodeURIComponent(user.githubLogin)}`}
                    onClick={() => {
                      playKeyClick();
                      closeAuthModal();
                    }}
                    className="hw-btn-pill inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold"
                  >
                    <UserCheck className="h-3.5 w-3.5" aria-hidden="true" />
                    {dict.account.profile}
                  </Link>
                ) : null}
                <button
                  type="button"
                  onClick={() => {
                    playKeyClick();
                    void handleLogout();
                  }}
                  disabled={busyAction === "logout"}
                  className="hw-btn-danger inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold"
                >
                  <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                  {dict.nav.signOut}
                </button>
              </div>
            </div>
          ) : null}

          <section className="space-y-2.5">
            <h3 className="font-mono text-[11px] font-bold uppercase tracking-wider text-[#45494f]">
              {dict.account.walletSection}
            </h3>
            <div className="flex flex-wrap gap-2">
              {!isConnected ? (
                <button
                  type="button"
                  onClick={() => {
                    playKeyClick();
                    void handleSiweLogin();
                  }}
                  disabled={busyAction !== null}
                  className="hw-btn-orange inline-flex min-h-10 items-center gap-2 rounded-lg px-3.5 py-2 font-mono text-xs font-bold uppercase"
                >
                  <Wallet className="h-4 w-4" aria-hidden="true" />
                  {busyAction === "siwe" ? dict.common.loading : dict.account.signInWallet}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      playKeyClick();
                      disconnect();
                    }}
                    className="hw-btn-pill inline-flex min-h-10 items-center gap-2 whitespace-nowrap rounded-lg px-3.5 py-2 font-mono text-xs font-bold"
                  >
                    {shortenAddress(address)} · {dict.account.disconnect}
                  </button>
                  {!user || user.walletAddress?.toLowerCase() !== address?.toLowerCase() ? (
                    <button
                      type="button"
                      onClick={() => {
                        playKeyClick();
                        void handleSiweLogin();
                      }}
                      disabled={busyAction !== null}
                      className="hw-btn-orange inline-flex min-h-10 items-center gap-2 rounded-lg px-3.5 py-2 font-mono text-xs font-bold uppercase"
                    >
                      {busyAction === "siwe" ? dict.common.loading : dict.account.signInWallet}
                    </button>
                  ) : null}
                </>
              )}

              {features.githubOAuthConfigured ? (
                <a
                  href="/api/auth/github"
                  onClick={playKeyClick}
                  className="hw-btn-dark inline-flex min-h-10 items-center gap-2 rounded-lg px-3.5 py-2 font-mono text-xs font-bold uppercase"
                >
                  <Github className="h-4 w-4" aria-hidden="true" />
                  GitHub
                </a>
              ) : null}

              {showFaucet ? (
                <button
                  type="button"
                  onClick={() => {
                    playKeyClick();
                    void handleMintFaucet();
                  }}
                  disabled={busyAction !== null}
                  className="hw-btn-yellow inline-flex min-h-10 items-center gap-2 rounded-lg px-3.5 py-2 font-mono text-xs font-bold"
                >
                  {busyAction === "mint" ? dict.common.loading : "+1k USDC"}
                </button>
              ) : null}
            </div>
          </section>

          <section className="space-y-2.5 border-t border-[#c4c4bb] pt-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-mono text-[11px] font-bold uppercase tracking-wider text-[#45494f]">
                {dict.account.telegramSection}
              </h3>
              <Link
                href="/wallet"
                onClick={() => {
                  playKeyClick();
                  closeAuthModal();
                }}
                className="inline-flex min-h-6 items-center font-mono text-[11px] font-bold uppercase text-[#a33000] hover:underline"
              >
                {dict.wallet.title} →
              </Link>
            </div>

            {tgError ? (
              <div className="rounded-lg border border-[#d67a8a] bg-[#fde2e6] px-3 py-2 text-xs font-medium text-[#841426]">
                {tgError}
              </div>
            ) : null}

            {tgConnected ? (
              <div className="hw-lcd flex flex-wrap items-center justify-between gap-2 px-3 py-2 font-mono text-xs">
                <div className="min-w-0">
                  <div className="font-bold text-[#112418]">
                    {telegramUsername ? `@${telegramUsername}` : "TON"}
                  </div>
                  {tonAddress ? (
                    <div className="text-[11px] text-[#1f422c]">
                      {shortenTonAddress(tonAddress, 6)}
                    </div>
                  ) : null}
                </div>
                <button
                  type="button"
                  disabled={tgBusy}
                  onClick={() => {
                    playKeyClick();
                    void disconnectTonWallet();
                  }}
                  className="hw-btn-pill min-h-8 rounded-md px-2.5 py-1 text-[10px] font-bold uppercase"
                >
                  {dict.account.disconnect}
                </button>
              </div>
            ) : null}

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={tgBusy}
                onClick={() => {
                  playKeyClick();
                  closeAuthModal();
                  void connectTonWallet();
                }}
                className="hw-btn-dark inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3 py-1.5 font-mono text-xs font-bold uppercase"
              >
                <Send className="h-3.5 w-3.5 text-[#ffd400]" aria-hidden="true" />
                {dict.common.connect}
              </button>
              <a
                href="https://t.me/wallet?attach=wallet"
                target="_blank"
                rel="noreferrer"
                className="hw-btn-pill inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3 py-1.5 font-mono text-xs font-bold uppercase"
              >
                @wallet ↗
              </a>
              {features.telegramWalletDemoEnabled ? (
                <button
                  type="button"
                  disabled={tgBusy}
                  onClick={() => {
                    playKeyClick();
                    void connectDemoWallet(activeDemoTelegramHandle)
                      .then(() => {
                        setStatusMessage(`Connected @${activeDemoTelegramHandle}`);
                      })
                      .catch((err) => {
                        setErrorMessage(
                          err instanceof Error ? err.message : "Failed to connect Demo @wallet",
                        );
                      });
                  }}
                  className="hw-btn-yellow inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3 py-1.5 font-mono text-xs font-bold uppercase"
                >
                  Demo (@{activeDemoTelegramHandle})
                </button>
              ) : null}
            </div>
          </section>

          {features.devAuthEnabled ? (
            <section className="space-y-2.5">
              <h3 className="font-mono text-[11px] font-bold uppercase tracking-wider text-[#45494f]">
                {dict.account.testAccounts}
              </h3>
              <div className="grid gap-2">
                {DEV_ACCOUNT_PRESETS.map((preset) => {
                  const isCurrent =
                    user?.walletAddress?.toLowerCase() === preset.walletAddress.toLowerCase();
                  return (
                    <button
                      key={preset.key}
                      type="button"
                      onClick={() => {
                        playKeyClick();
                        void handleDevLogin(preset.walletAddress, preset.handle, preset.label);
                      }}
                      disabled={busyAction !== null}
                      className={cn(
                        "flex items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-left transition",
                        isCurrent
                          ? "border-[#c93b00] bg-[#fff3ec]"
                          : "border-[#bdbdb4] bg-[#f6f6f2] hover:border-[#181a1d] hover:bg-white",
                      )}
                    >
                      <div className="min-w-0">
                        <div className="truncate text-sm font-bold text-[#181a1d]">
                          {preset.label}
                        </div>
                        <div className="truncate text-xs text-[#45494f]">{preset.role}</div>
                      </div>
                      <span className="shrink-0 whitespace-nowrap rounded border border-[#c8c8bf] bg-[#e9e9e2] px-2 py-0.5 font-mono text-xs font-semibold text-[#181a1d]">
                        {shortenAddress(preset.walletAddress)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          ) : null}

          {user ? (
            <form
              onSubmit={handleUpdateProfile}
              className="space-y-3 border-t border-[#c4c4bb] pt-4"
            >
              <h3 className="font-mono text-[11px] font-bold uppercase tracking-wider text-[#45494f]">
                {dict.account.profile}
              </h3>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="nav-display-name"
                    className="mb-1 block font-mono text-[11px] font-semibold uppercase text-[#45494f]"
                  >
                    {dict.account.displayName}
                  </label>
                  <input
                    id="nav-display-name"
                    type="text"
                    value={displayNameInput}
                    onChange={(e) => setDisplayNameInput(e.target.value)}
                    placeholder={user.displayName}
                    className="hw-input w-full px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <div className="mb-1 font-mono text-[11px] font-semibold uppercase text-[#45494f]">
                    {dict.account.githubAccount}
                  </div>
                  <div className="flex min-h-10 items-center justify-between rounded-lg border border-[#bdbdb4] bg-[#ecece6] px-3 py-2 font-mono text-xs text-[#181a1d]">
                    <span>
                      {user.githubLogin ? `@${user.githubLogin}` : dict.account.notLinked}
                    </span>
                    {features.githubOAuthConfigured && !user.githubLogin ? (
                      <a
                        href="/api/auth/github"
                        className="font-bold text-[#a33000] hover:underline"
                      >
                        {dict.account.linkGithub}
                      </a>
                    ) : null}
                  </div>
                </div>
              </div>
              <button
                type="submit"
                disabled={busyAction === "profile" || !displayNameInput.trim()}
                className="hw-btn-dark inline-flex min-h-9 items-center rounded-lg px-4 py-1.5 font-mono text-xs font-bold uppercase"
              >
                {busyAction === "profile" ? dict.common.loading : dict.common.save}
              </button>
            </form>
          ) : null}
        </div>
      </DialogModal>
    </>
  );
}
