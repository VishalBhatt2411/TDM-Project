import * as React from "react";
import { useLocation } from "react-router-dom";

const SITE_NAME = "TDM";
/** How long after a navigation to keep watching for the page's heading to appear or change (lazy chunk, data fetch). */
const HEADING_WAIT_MS = 5000;

/**
 * A single-page app swaps content without a page load, so assistive tech hears nothing on navigation.
 * On every route change: title the tab after the page's <h1>, and move focus to that heading so a screen reader
 * announces the new page and keyboard users continue from the top of it. The first load is only titled, never focused.
 * Pages whose heading arrives late or changes while loading are handled by watching the DOM briefly.
 */
export function useRouteAnnouncer() {
  const { pathname } = useLocation();
  const baseTitle = React.useRef(document.title);
  const previousPath = React.useRef<string | null>(null);

  React.useEffect(() => {
    // Compare paths rather than counting runs: StrictMode runs this effect twice on mount.
    const isNavigation = previousPath.current !== null && previousPath.current !== pathname;
    previousPath.current = pathname;
    document.title = baseTitle.current;

    let focusHandled = false;
    const announce = () => {
      const heading = document.querySelector("h1");
      if (!heading) return;
      const text = heading.textContent?.trim();
      // Re-read the title while watching: a heading can change as the page resolves (e.g. "Confirming…" -> "Confirmed").
      if (text && document.title !== `${text} | ${SITE_NAME}`) document.title = `${text} | ${SITE_NAME}`;
      if (focusHandled) return;
      focusHandled = true;
      // Don't pull focus from a user who has already started working inside the new page.
      if (isNavigation && !document.querySelector("main")?.contains(document.activeElement)) {
        heading.setAttribute("tabindex", "-1");
        heading.classList.add("outline-none");
        heading.focus({ preventScroll: true });
      }
    };

    announce();
    const observer = new MutationObserver(announce);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    const timeout = window.setTimeout(() => observer.disconnect(), HEADING_WAIT_MS);
    return () => {
      observer.disconnect();
      window.clearTimeout(timeout);
    };
  }, [pathname]);
}
