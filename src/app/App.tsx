import React, { useState, useEffect, useCallback, useMemo, useRef, Component, lazy, Suspense } from "react";
import { AnimatePresence, motion, MotionConfig } from "motion/react";
import { Toaster, toast } from "sonner";
import { Disc3 } from "./components/icons";
import { AppProvider, useApp, readActiveSessionToken, dropActiveSessionAndReload } from "./components/app-context";
import { BottomTabBar, DesktopScreenTitle, DesktopSidebar, MobileHeader } from "./components/navigation";
import { CrateBrowser } from "./components/crate-browser";
import { PurgeTracker } from "./components/purge-tracker";
import { Stacks } from "./components/stacks";
import { Wantlist } from "./components/wantlist";
import { SettingsScreen } from "./components/settings-screen";
import { FollowingScreen } from "./components/following-screen";
import { getContentTokens } from "./components/theme";
import { useShake } from "./components/use-shake";
import { FeedScreen } from "./components/feed-screen";
import { SplashScreen } from "./components/splash-screen";
import { AuthCallback } from "./components/auth-callback";
import { SharedSessionPage } from "./components/shared-session-page";
import { NativeCallbackPage } from "./components/native-callback-page";
import { LoadingScreen } from "./components/loading-screen";
import { StackPickerSheet } from "./components/stack-picker-sheet";
import { EASE_OUT, DURATION_FAST, DURATION_NORMAL } from "./components/motion-tokens";
import { initiateDiscogsOAuth, oauthInFlight } from "./components/oauth-helpers";
import { reportError } from "./lib/report-error";
import { isNewerBuildDeployed, isStaleBuildError } from "./lib/stale-build";
import { isConvexQueryError, isSessionGone } from "./lib/session-check";
import { hardReload, recoverFromStaleBuild } from "./lib/pwa-update";
import { hasOpenDialogs } from "./lib/dialog-stack";
import { InstallNudge } from "./components/install-nudge";
import { OfflineBanner } from "./components/offline-banner";
import { ShareActivityPrompt } from "./components/share-activity-prompt";
/* HMR rebuild trigger — v4 */
/* unicorn-bg removed — WebGL scene deferred to deployment phase */
/* nav-clearance: the height the fixed bottom nav overlays.
   scroll-bottom-pad: nav-clearance + a uniform base, for scrolling content.
   Every scroll container uses --scroll-bottom-pad so the final gap above the
   nav is identical on every screen; --nav-clearance is used bare only by
   centered empty states, where a base offset would decenter the block. */

// Code-split the two heaviest modules off the critical path:
//  - reports-screen pulls in Recharts (+d3) — ~450 kB min, only needed on Insights
//  - album-detail is a 3k-line panel never needed for first paint
// Both chunks are prefetched at idle after mount so navigation stays instant.
const ReportsScreen = lazy(() =>
  import("./components/reports-screen").then((m) => ({ default: m.ReportsScreen }))
);
const AlbumDetailPanel = lazy(() =>
  import("./components/album-detail").then((m) => ({ default: m.AlbumDetailPanel }))
);
const DiscogsSearchSheet = lazy(() =>
  import("./components/discogs-search-sheet").then((m) => ({ default: m.DiscogsSearchSheet }))
);
const AlbumDetailSheet = lazy(() =>
  import("./components/album-detail").then((m) => ({ default: m.AlbumDetailSheet }))
);

function ScreenLoadingFallback() {
  return (
    <div className="flex-1 flex items-center justify-center">
      <Disc3 size={28} className="disc-spinner" style={{ color: "var(--c-text-muted)" }} />
    </div>
  );
}

/**
 * Root error boundary.
 *
 * Most errors here are real bugs and still land on the raw trace — during the
 * beta that stack is worth more than a friendly apology. One class is not a
 * bug: a Convex deploy landing while this tab still runs the previous build
 * makes `useQuery` throw a mismatch error during render (see lib/stale-build).
 * Nothing is broken, the client is just behind, which is why force-closing the
 * PWA always "fixed" it — that let the waiting service worker take over. So
 * that case gets the service worker applied for the user instead of a trace,
 * and only falls back to a Reload card if no matching build shows up.
 *
 * The other non-bug is a session that ended while the tab was open (signed out
 * or wiped from another device, or expired): every authenticated `useQuery`
 * throws at once. A failed query therefore gets a quick check with the server
 * ("checking"), and only a token the server positively no longer knows is
 * dropped, promoting the next stored account or landing on login. Anything else
 * falls through to the trace.
 */
class ErrorBoundary extends Component<
  { children: React.ReactNode },
  { error: Error | null; phase: "ok" | "recovering" | "checking" | "stale" | "fatal" }
> {
  private recovering = false;
  private checking = false;

  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { error: null, phase: "ok" };
  }
  static getDerivedStateFromError(error: Error) {
    if (isStaleBuildError(error)) return { error, phase: "recovering" as const };
    if (isConvexQueryError(error)) return { error, phase: "checking" as const };
    return { error, phase: "fatal" as const };
  }
  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    if (!isStaleBuildError(error) && isConvexQueryError(error)) {
      if (this.checking) return;
      this.checking = true;
      const token = readActiveSessionToken();
      // Both questions go out at once; each answers false when it can't tell.
      void Promise.all([
        token ? isSessionGone(token) : Promise.resolve(false),
        isNewerBuildDeployed(),
      ]).then(([gone, newerBuild]) => {
        // A session that ended is not a bug, so it isn't reported.
        if (gone && token) {
          dropActiveSessionAndReload(token);
          return;
        }
        reportError(error, { componentStack: errorInfo.componentStack });
        // Prod redacts "Could not find public function" to "Server Error", so
        // a stale tab only shows up as a different build being live.
        if (newerBuild) {
          this.recoverStaleBuild();
          return;
        }
        this.setState({ phase: "fatal" });
      });
      return;
    }
    reportError(error, { componentStack: errorInfo.componentStack });
    if (!isStaleBuildError(error)) return;
    this.recoverStaleBuild();
  }
  private recoverStaleBuild() {
    if (this.recovering) return;
    this.recovering = true;
    this.setState({ phase: "recovering" });
    // Resolves true only as the page is already reloading onto the new build.
    void recoverFromStaleBuild().then((applied) => {
      if (!applied) this.setState({ phase: "stale" });
    });
  }
  render() {
    const { phase, error } = this.state;

    // Rendered outside the token cascade (getContentTokens is spread onto
    // <main>), so var(--c-*) would not resolve here — these two states use
    // colors that read on either theme, per the detached-component pattern.
    if (phase === "recovering" || phase === "checking") {
      return (
        <div
          className="flex flex-col items-center justify-center gap-3"
          style={{ height: "100dvh", color: "#8A8F98" }}
        >
          <Disc3 size={28} className="disc-spinner" />
          <p style={{ fontSize: 14, fontWeight: 500 }}>{phase === "checking" ? "Loading" : "Updating"}</p>
        </div>
      );
    }

    if (phase === "stale") {
      return (
        <div
          className="flex flex-col items-center justify-center gap-4 px-8 text-center"
          style={{ height: "100dvh", color: "#8A8F98" }}
        >
          <p style={{ fontFamily: "'Mona Sans', sans-serif", fontSize: 22, fontWeight: 700 }}>
            Update needed
          </p>
          <p style={{ fontSize: 14, maxWidth: 300 }}>
            This version is out of step with the server. Reload to continue.
          </p>
          <button
            type="button"
            onClick={() => hardReload()}
            className="tappable"
            style={{
              marginTop: 4,
              padding: "10px 24px",
              borderRadius: 999,
              background: "#EBFD00",
              color: "#16181C",
              fontSize: 14,
              fontWeight: 600,
              border: "none",
            }}
          >
            Reload
          </button>
        </div>
      );
    }

    if (phase === "fatal") {
      return (
        <div style={{ padding: 40, color: "red", fontFamily: "monospace", whiteSpace: "pre-wrap" }}>
          <h1>App Error</h1>
          <p>{error?.message}</p>
          <p>{error?.stack}</p>
        </div>
      );
    }

    return this.props.children;
  }
}

function AppContent() {
  const {
    screen, showAlbumDetail, selectedAlbum, selectedWantItem, selectedFeedAlbum,
    showDiscogsSearch, setShowDiscogsSearch,
    isDarkMode, albums, setSelectedAlbumId, setShowAlbumDetail, cachedSyncStats,
    setSelectedWantItem, setSelectedFeedAlbum,
    setScreen,
    connectDiscogsRequested, clearConnectDiscogsRequest,
    stackPickerAlbumId,
    isAuthenticated, isAuthLoading, isSyncing, isSyncingFollowing, syncProgress, loginWithOAuth,
    showSharePrompt,
    shakeToRandom, setShakeToRandom,
  } = useApp();
  const [isDesktop, setIsDesktop] = useState(false);
  const [splashDismissed, setSplashDismissed] = useState(false);
  const [shakeEntrance, setShakeEntrance] = useState(false);
  const [authCallbackMessage, setAuthCallbackMessage] = useState("");
  const [heroVisible, setHeroVisible] = useState(true);

  // Four-phase state machine for the initial loading screen:
  //   'idle'               — not started or fully done; no loading screen
  //   'syncing'            — isAuthLoading was true; keep loading screen up even
  //                         after albums arrive, because isSyncing is still true
  //   'syncing_following'  — collection sync done, now syncing followed users' feeds
  //   'complete'           — isSyncing just went false; show progress=100 for 500ms
  //                         then transition back to 'idle'
  const [loadPhase, setLoadPhase] = useState<'idle' | 'syncing' | 'syncing_following' | 'complete'>('idle');
  // Guards against the ~1ms window where isAuthLoading and isSyncing are both
  // false before the actual sync has started. Prevents premature 'complete'.
  const hasSeenSyncingRef = useRef(false);
  // Guards the iOS motion permission check so it only fires once per session.
  const hasDonePermissionCheckRef = useRef(false);

  // Desktop: Escape closes the album detail side panel — but only when no
  // overlay is stacked above it. Overlays that own Escape register on the
  // dialog stack, so hasOpenDialogs() covers them without naming any of them
  // here. The one name left is Look It Up: it's a full-screen panel that
  // doesn't handle Escape at all, so nothing pushes a token for it and the
  // side panel behind it would otherwise close. Register it on the stack and
  // this guard can drop to hasOpenDialogs() alone.
  useEffect(() => {
    if (!isDesktop || !showAlbumDetail) return;
    if (showDiscogsSearch) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (hasOpenDialogs()) return; // a sheet/lightbox above the panel owns Escape
      setShowAlbumDetail(false);
      setSelectedAlbumId(null);
      setSelectedWantItem(null);
      setSelectedFeedAlbum(null);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [isDesktop, showAlbumDetail, showDiscogsSearch, setShowAlbumDetail, setSelectedAlbumId, setSelectedWantItem, setSelectedFeedAlbum]);

  // On boot, silently verify iOS motion permission is still valid when the
  // shake preference is enabled. iOS can revoke DeviceMotion permission after
  // clearing browsing data or reinstalling the PWA. If revoked, reset the
  // preference and show a toast so the user knows to re-enable it.
  useEffect(() => {
    if (hasDonePermissionCheckRef.current) return;
    if (!shakeToRandom) return;
    if (typeof DeviceMotionEvent === 'undefined') return;
    if (typeof (DeviceMotionEvent as any).requestPermission !== 'function') return;

    hasDonePermissionCheckRef.current = true;

    (async () => {
      try {
        const result = await (DeviceMotionEvent as any).requestPermission();
        if (result !== 'granted') {
          setShakeToRandom(false);
          toast("Shake permission reset. Re-enable in Settings.", { duration: 5000 });
        }
      } catch {
        setShakeToRandom(false);
        toast("Shake permission reset. Re-enable in Settings.", { duration: 5000 });
      }
    })();
  }, [shakeToRandom, setShakeToRandom]);

  // Enter 'syncing' once isAuthLoading becomes true (returning user session start)
  useEffect(() => {
    if (isAuthLoading && loadPhase === 'idle') {
      setLoadPhase('syncing');
    }
  }, [isAuthLoading, loadPhase]);

  // Track when isSyncing goes true during the 'syncing' phase so we know the
  // real sync has actually started and it's safe to complete later.
  useEffect(() => {
    if ((loadPhase === 'syncing' || loadPhase === 'syncing_following') && isSyncing) {
      hasSeenSyncingRef.current = true;
    }
  }, [loadPhase, isSyncing]);

  // Transition syncing → syncing_following when the following feed sync starts
  useEffect(() => {
    if (loadPhase === 'syncing' && isSyncingFollowing) {
      setLoadPhase('syncing_following');
    }
  }, [loadPhase, isSyncingFollowing]);

  // Exit 'syncing' or 'syncing_following' once isAuthLoading and isSyncing are both false.
  // Two exit paths:
  //   Authenticated: hasSeenSyncingRef is true (sync ran) → go to 'complete'
  //                  so the progress bar can animate to 100% before dismissing.
  //   No-session:    hasSeenSyncingRef is false (Convex resolved with no user,
  //                  sync never started) → go straight to 'idle' so the splash
  //                  screen is not blocked by a 'syncing' phase that never ends.
  useEffect(() => {
    if (loadPhase !== 'syncing' && loadPhase !== 'syncing_following') return;
    if (isSyncing || isAuthLoading) return;
    if (hasSeenSyncingRef.current) {
      // Authenticated path: sync ran and finished — advance to complete
      setLoadPhase('complete');
    } else {
      // No-session path: Convex resolved with no user, sync never started — go straight to idle
      setLoadPhase('idle');
    }
  }, [loadPhase, isSyncing, isAuthLoading]);

  // Separate effect for 'complete' → 'idle' so the timer isn't cancelled by
  // the cleanup of the 'syncing' → 'complete' effect above (which re-runs when
  // loadPhase changes, clearing its own setTimeout before it fires).
  useEffect(() => {
    if (loadPhase !== 'complete') return;
    const id = setTimeout(() => {
      hasSeenSyncingRef.current = false;
      setLoadPhase('idle');
    }, 500);
    return () => clearTimeout(id);
  }, [loadPhase]);

  // OAuth abandonment detection.
  //
  // oauthInFlight.current is set to true in handleLoginWithDiscogs the moment
  // the OAuth redirect begins, and cleared by auth-callback.tsx the moment a
  // successful return is confirmed (before any visibilitychange can fire on the
  // callback page).
  //
  // When the app regains visibility with the flag still true, it means the user
  // backed out of the Discogs auth page without completing OAuth. Reset all
  // loading state so the splash screen returns to its default state.
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && oauthInFlight.current) {
        oauthInFlight.current = false;
        hasSeenSyncingRef.current = false;
        setLoadPhase('idle');
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, []);

  // Detect if we're on the OAuth callback URL
  const [isAuthCallback, setIsAuthCallback] = useState(() => {
    return window.location.pathname === "/auth/callback" &&
      window.location.search.includes("oauth_token");
  });

  /* iOS PWA zoom fix — ensure viewport disables user scaling so inputs
     below 16px don't trigger Safari's auto-zoom. Runs once on mount. */
  useEffect(() => {
    let meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    if (meta) {
      meta.setAttribute("content", "width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover");
    } else {
      meta = document.createElement("meta");
      meta.name = "viewport";
      meta.content = "width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover";
      document.head.appendChild(meta);
    }

    /* iOS PWA home screen icon + fullscreen launch meta tags */
    const ensureMeta = (name: string, content: string) => {
      let el = document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
      if (!el) {
        el = document.createElement("meta");
        el.name = name;
        el.content = content;
        document.head.appendChild(el);
      }
    };
    ensureMeta("apple-mobile-web-app-capable", "yes");
    ensureMeta("apple-mobile-web-app-status-bar-style", "black-translucent");
  }, []);

  // Show splash when no data loaded and user hasn't authenticated or dismissed
  const showSplash = !splashDismissed && albums.length === 0 && !isAuthenticated;

  // Re-show splash if all data is wiped (e.g. "Wipe All Data" or sign out)
  useEffect(() => {
    if (albums.length === 0 && !isAuthenticated) {
      setSplashDismissed(false);
    }
  }, [albums.length, isAuthenticated]);

  // React to in-app "Connect Discogs" requests (e.g. from Feed empty state)
  useEffect(() => {
    if (connectDiscogsRequested) {
      clearConnectDiscogsRequest();
      setSplashDismissed(false);
    }
  }, [connectDiscogsRequested, clearConnectDiscogsRequest]);

  useEffect(() => {
    const mql = window.matchMedia("(min-width: 1024px)");
    const onChange = () => setIsDesktop(mql.matches);
    mql.addEventListener("change", onChange);
    setIsDesktop(mql.matches);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  // Prefetch the lazy chunks at idle so opening an album or Insights never
  // waits on the network. Errors are ignored — the Suspense boundaries retry
  // on actual use.
  useEffect(() => {
    if (!isAuthenticated) return;
    const idle = (window as any).requestIdleCallback ?? ((fn: () => void) => setTimeout(fn, 2000));
    const handle = idle(() => {
      import("./components/album-detail").catch(() => {});
      import("./components/reports-screen").catch(() => {});
    });
    return () => {
      const cancel = (window as any).cancelIdleCallback ?? clearTimeout;
      cancel(handle);
    };
  }, [isAuthenticated]);

  const handleShake = useCallback(() => {
    if (albums.length === 0) return;
    const randomAlbum = albums[Math.floor(Math.random() * albums.length)];
    setShakeEntrance(true);
    setSelectedAlbumId(randomAlbum.id);
    setShowAlbumDetail(true);
  }, [albums, setSelectedAlbumId, setShowAlbumDetail]);

  // Reset shake entrance flag once the sheet is closed
  useEffect(() => {
    if (!showAlbumDetail) setShakeEntrance(false);
  }, [showAlbumDetail]);

  // Note: this threshold overrides the default in use-shake.ts — update both if changing
  useShake({
    onShake: handleShake,
    enabled: !isDesktop && shakeToRandom,
    threshold: 25,
    timeout: 1000,
  });

  const renderScreen = () => {
    switch (screen) {
      case "crate":
        return <CrateBrowser />;
      case "purge":
        return <PurgeTracker />;
      case "stacks":
        return <Stacks />;
      case "wants":
        return <Wantlist />;
      case "following":
        return <FollowingScreen />;
      case "settings":
        return <SettingsScreen />;
      case "reports":
        return (
          <Suspense fallback={<ScreenLoadingFallback />}>
            <ReportsScreen />
          </Suspense>
        );
      case "feed":
        return <FeedScreen onHeroVisibility={setHeroVisible} />;
      default:
        return <CrateBrowser />;
    }
  };

  const mobilePaddingBottom = isDesktop ? "0px" : "calc(84px + env(safe-area-inset-bottom, 0px))";
  // Uniform breathing room between the last row of scrolling content and the
  // nav clearance zone. 32px is the largest base any screen shipped before
  // this was centralized, so no screen lost room when they were unified.
  const scrollBottomPad = `calc(32px + ${mobilePaddingBottom})`;
  const contentTokens = useMemo(() => getContentTokens(isDarkMode), [isDarkMode]);

  // Sync html background with JS dark mode so overscroll/transparent areas don't show stale light color
  useEffect(() => {
    document.documentElement.style.backgroundColor = isDarkMode ? "#060708" : "#F9F9FA";
  }, [isDarkMode]);

  // The colour iOS paints behind the status bar. It matches the TOP of the
  // radial gradient, not --c-bg or the html overscroll colour — those are the
  // gradient's outer edge and would seam against the bar.
  const statusBarColor = isDarkMode ? "#101214" : "#FFFFFF";

  // Keep theme-color on the in-app theme. This does NOT drive the iOS status
  // bar — iOS 27 ignores theme-color entirely (StatusBarSampler below is what
  // colors that strip). It still drives Android/desktop browser chrome, and the
  // tags it replaced were inverted (dark resolved to brand yellow), which
  // black-translucent had been hiding.
  useEffect(() => {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", statusBarColor);
  }, [statusBarColor]);

  /** Radial gradient background — soft cool-gray lift from top center */
  const gradientBg = isDarkMode
    ? "radial-gradient(ellipse 120% 60% at 50% 0%, #101214 0%, #060708 100%)"
    : "radial-gradient(200% 100% at 50% 0%, #FFF 21.36%, #E4E7EA 100%)";

  const handleLoginWithDiscogs = useCallback(async () => {
    oauthInFlight.current = true;
    try {
      await initiateDiscogsOAuth();
      // Redirect to Discogs begins — page will navigate away.
      // oauthInFlight.current stays true until auth-callback clears it.
    } catch (err) {
      oauthInFlight.current = false;
      throw err; // Re-throw so SplashScreen can show the error
    }
  }, []);

  const handleAuthSuccess = useCallback(async (user: {
    username: string;
    avatarUrl: string;
    sessionToken: string;
    is_new: boolean;
  }) => {
    // OAuth complete — wire into app-context, trigger initial sync
    setIsAuthCallback(false);
    setSplashDismissed(true);
    setScreen("feed");
    toast.success("Connected.", { duration: 2000 });
    try {
      await loginWithOAuth(user);
    } catch (err: any) {
      console.error("[OAuth] Post-login sync failed:", err);
      toast.error("Sync failed. Try again from Settings.");
    }
  }, [setScreen, loginWithOAuth]);

  const handleAuthError = useCallback((error: string) => {
    setIsAuthCallback(false);
    toast.error(error || "Login failed", { duration: 3000 });
  }, []);

  // Show loading screen during OAuth callback, auth loading, or sync phases.
  // AuthCallback is rendered headless (returns null) alongside a single
  // LoadingScreen instance so the progress bar never resets mid-sequence.
  if (isAuthCallback || isAuthLoading || loadPhase === 'syncing' || loadPhase === 'syncing_following' || loadPhase === 'complete') {
    // "Loading collection" is the boot fallback, and it is deliberately not
    // "Syncing collection": this screen is gated on isAuthLoading, which covers
    // session restore and Convex cache hydration and makes zero Discogs
    // requests. On a warm open inside the 24h TTL no sync runs at all. Once a
    // real sync starts, syncProgress takes over with the honest per-page
    // message ("Syncing collection (150 of 300)"). Do not unify the two.
    const loadingMessage = syncProgress || authCallbackMessage || (isAuthCallback ? "Authenticating" : "Loading collection");
    return (
      <>
        {isAuthCallback && (
          <AuthCallback
            onSuccess={handleAuthSuccess}
            onError={handleAuthError}
            onStatusChange={setAuthCallbackMessage}
          />
        )}
        <LoadingScreen
          message={loadingMessage}
          progress={loadPhase === 'complete' ? 100 : undefined}
          stats={cachedSyncStats}
        />
      </>
    );
  }

  if (showSplash) {
    return (
      <SplashScreen
        isDarkMode={true}
        onLoginWithDiscogs={handleLoginWithDiscogs}
      />
    );
  }

  if (isAuthenticated && showSharePrompt) {
    return <ShareActivityPrompt />;
  }

  return (
    <div
      className="app-viewport w-screen flex overflow-hidden"
      style={{
        // Height comes from the .app-viewport class: 100dvh in the browser
        // (clears iOS Safari's chrome), 100vh in an installed PWA (standalone
        // has no chrome, and 100dvh there mis-anchors the fixed bottom nav,
        // floating it above the home indicator). See theme.css.
        fontFamily: "'DM Sans', system-ui, -apple-system, sans-serif",
        backgroundColor: isDarkMode ? "#0A0C0F" : "#E4E7EA",
        background: gradientBg,
        "--app-bg": isDarkMode ? "#0A0C0F" : "#E4E7EA",
      } as React.CSSProperties}
    >
      {/* Status bar sampler — how iOS decides what colour to paint behind the
          status bar in an installed web app. It must be a REAL element with a
          real background-color: iOS reads the element, not the rendered pixels,
          so a ::before, a gradient, or the app root's own background are all
          invisible to it, and theme-color is ignored outright on iOS 27. 1px is
          enough to be sampled, and it carries the gradient's top colour, so it
          is invisible in the layout either way. Kept at the bottom of the
          stacking order so an open sheet is never crossed by a hairline. */}
      <div
        aria-hidden="true"
        style={{
          position: "fixed",
          top: 0,
          left: 0,
          right: 0,
          height: "1px",
          backgroundColor: statusBarColor,
          pointerEvents: "none",
          zIndex: 0,
        }}
      />

      <DesktopSidebar />

      {/* Content column — everything right of the desktop rail. On mobile the
          rail is hidden, so this is the full viewport. */}
      <div className="flex-1 flex flex-col overflow-hidden min-w-0">
      <div className="flex-1 flex overflow-hidden min-w-0">
        <div className="flex-1 flex lg:justify-center overflow-hidden min-w-0">
          <main
            className="flex-1 lg:flex-initial flex flex-col overflow-hidden min-w-0"
            style={{
              ...contentTokens,
              backgroundColor: "transparent",
              transition: "background-color 200ms ease",
              maxWidth: isDesktop ? "1280px" : undefined,
              width: "100%",
              position: "relative",
            } as React.CSSProperties}
          >
            <InstallNudge />
            <OfflineBanner />
            {/* Mobile header — always visible */}
            <div
              className="lg:hidden"
              style={{
                paddingTop: "env(safe-area-inset-top, 0px)",
                ...(screen === "feed"
                  ? {
                      position: "absolute" as const,
                      top: 0,
                      left: 0,
                      right: 0,
                      zIndex: 50,
                      background: heroVisible ? "transparent" : "var(--c-surface)",
                      transition: "background 300ms ease",
                    }
                  : { flexShrink: 0 }),
              }}
            >
              <MobileHeader />
            </div>
            {/* Keyed on screen so each tab switch fades the incoming screen in */}
            <motion.div
              key={screen}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ duration: DURATION_FAST, ease: EASE_OUT }}
              className="flex-1 flex flex-col overflow-hidden"
              style={{
                "--nav-clearance": mobilePaddingBottom,
                "--scroll-bottom-pad": scrollBottomPad,
              } as React.CSSProperties}
            >
              <DesktopScreenTitle />
              {/* min-h-0 lets this shrink inside the flex column; screens whose
                  root is h-full resolve against it rather than against the
                  column that now also holds the title */}
              <div className="flex-1 min-h-0 flex flex-col">
                {renderScreen()}
              </div>
            </motion.div>
          </main>
        </div>

        <AnimatePresence>
          {isDesktop && showAlbumDetail && (selectedAlbum || selectedWantItem || selectedFeedAlbum) && (
            <motion.div
              initial={{ width: 0, opacity: 0 }}
              animate={{ width: 380, opacity: 1 }}
              exit={{ width: 0, opacity: 0 }}
              transition={{ duration: DURATION_NORMAL, ease: EASE_OUT }}
              role="complementary"
              aria-label="Album details"
              className="hidden lg:flex flex-col flex-shrink-0 border-l overflow-hidden relative z-[110]"
              style={{
                ...contentTokens,
                minWidth: 0,
                backgroundColor: "var(--c-surface)",
                borderColor: "var(--c-border-strong)",
                transition: "background-color 200ms ease, border-color 200ms ease",
              } as React.CSSProperties}
            >
              <div className="w-[380px] h-full">
                <Suspense fallback={null}>
                  <AlbumDetailPanel />
                </Suspense>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
      </div>

      {/* Scroll fade overlay — dissolves content above the floating bottom nav (mobile only) */}
      {!stackPickerAlbumId && (
        <div
          className="fixed left-0 right-0 pointer-events-none lg:hidden"
          style={{
            bottom: 0,
            height: "calc(128px + env(safe-area-inset-bottom, 0px))",
            zIndex: 100,
            background: "linear-gradient(to bottom, transparent, var(--app-bg))",
          }}
        />
      )}

      <BottomTabBar />

      <AnimatePresence>
        {showAlbumDetail && (selectedAlbum || selectedWantItem || selectedFeedAlbum) && (
          <Suspense fallback={null}>
            <AlbumDetailSheet shakeEntrance={shakeEntrance} />
          </Suspense>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {showDiscogsSearch && (
          <Suspense fallback={null}>
            <DiscogsSearchSheet onClose={() => setShowDiscogsSearch(false)} />
          </Suspense>
        )}
      </AnimatePresence>

      <StackPickerSheet />

      <Toaster
        position="top-center"
        duration={2500}
        theme={isDarkMode ? "dark" : "light"}
        richColors
      />
    </div>
  );
}

export default function App() {
  // Public shared-session route — rendered logged-out, outside AppProvider so
  // an anonymous viewer never mounts the auth/sync machinery. The unguessable
  // shareId in the path is the capability (see convex/stacks.ts getShared).
  if (window.location.pathname.startsWith("/s/")) {
    return (
      <ErrorBoundary>
        <SharedSessionPage />
      </ErrorBoundary>
    );
  }
  // The iOS app's login callback, reached in a browser only when the app
  // isn't there to receive it (see native-callback-page.tsx).
  if (window.location.pathname === "/auth/native-callback") {
    return <NativeCallbackPage />;
  }
  return (
    <ErrorBoundary>
      <AppProvider>
        {/* reducedMotion="user" — Framer Motion honors the OS prefers-reduced-motion
            setting (transform/layout animations disabled, opacity preserved).
            CSS animations are already covered by the media query in theme.css. */}
        <MotionConfig reducedMotion="user">
          <AppContent />
        </MotionConfig>
      </AppProvider>
    </ErrorBoundary>
  );
}
