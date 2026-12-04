const FONT_STYLESHEET = "https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600;700&family=Inter:wght@400;500;600;700;800&family=Noto+Sans+JP:wght@400;500;600;700&family=Noto+Sans+SC:wght@400;500;600;700&family=Noto+Sans+Khmer:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap";

/** Paint with the existing system font stack first. The external font CSS must
 * not delay app startup or the first price/amount on a slow or filtered network. */
export function loadOptionalWebFonts() {
  const id = "btcbox-optional-web-fonts";
  const append = () => {
    if (document.getElementById(id)) return;
    const fonts = document.createElement("link");
    fonts.id = id;
    fonts.rel = "stylesheet";
    fonts.href = FONT_STYLESHEET;
    fonts.setAttribute("fetchpriority", "low");
    document.head.append(fonts);
  };
  const afterFirstFrame = () => requestAnimationFrame(() => requestAnimationFrame(append));
  if (document.readyState === "complete") afterFirstFrame();
  else window.addEventListener("load", afterFirstFrame, { once: true });
}
