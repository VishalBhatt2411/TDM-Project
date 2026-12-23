import { useTranslation } from "react-i18next";

/** Id of the <main> element a layout exposes as the skip target. */
export const MAIN_CONTENT_ID = "main-content";

/** First tab stop on the page: lets keyboard and screen-reader users jump past the header navigation. */
export function SkipLink() {
  const { t } = useTranslation();

  return (
    <a
      href={`#${MAIN_CONTENT_ID}`}
      className="sr-only rounded-md bg-background px-4 py-2 text-sm font-medium text-foreground shadow-lg focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onClick={(e) => {
        // Focus the target directly; a plain hash navigation would add a history entry the router doesn't expect.
        e.preventDefault();
        document.getElementById(MAIN_CONTENT_ID)?.focus();
      }}
    >
      {t("nav.skipToContent", { defaultValue: "Skip to main content" })}
    </a>
  );
}
