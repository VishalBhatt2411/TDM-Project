import * as React from "react";
import { useLocation } from "react-router-dom";

const SITE_NAME = "TDM";
/** How long to wait for a lazily loaded or data-driven page to render its heading before giving up. */
const HEADING_WAIT_MS = 5000;

/**
 * A single-page app swaps content without a page load, so assistive tech hears nothing on navigation.
 * On every route change: title the tab after the page's <h1>, and move focus to that heading so a screen reader
 * announces the new page and keyboard users continue from the top of it. The first load is only titled, never focused.
 * Pages whose heading arrives late (lazy chunk, data fetch) are handled by watching the DOM for it.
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

    const announce = () => {
      const heading = document.querySelector("h1");
      if (!heading) return false;
      const text = heading.textContent?.trim();
      if (text) document.title = `${text} | ${SITE_NAME}`;
      // Don't pull focus from a user who has already started working inside the new page.
      if (isNavigation && !document.querySelector("main")?.contains(document.activeElement)) {
        heading.setAttribute("tabindex", "-1");
        heading.classList.add("outline-none");
        heading.focus({ preventScroll: true });
      }
      return true;
    };

    if (announce()) return;
    const observer = new MutationObserver(() => {
      if (announce()) observer.disconnect();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const timeout = window.setTimeout(() => observer.disconnect(), HEADING_WAIT_MS);
    return () => {
      observer.disconnect();
      window.clearTimeout(timeout);
    };
  }, [pathname]);
}
