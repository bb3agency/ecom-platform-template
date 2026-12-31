/**
 * Opens a courier label the backend rendered as a full HTML page (Delhivery).
 *
 * A tab opened by this app, whether from a Blob URL or as a blank window, INHERITS the
 * app's Content-Security-Policy. That policy refuses inline `<style>`, `<script>` and
 * `onclick`, so the label's own markup used to show unstyled with dead buttons. The label's
 * CSS is therefore applied as a constructed stylesheet and its buttons are wired from here,
 * both of which the policy allows without being loosened.
 */

export interface LabelParts {
  /** The label's own CSS, taken out of its `<style>` elements. */
  css: string;
  /** The same page without anything the policy would refuse. */
  html: string;
}

export function splitLabelHtml(labelHtml: string): LabelParts {
  const css: string[] = [];
  const html = labelHtml
    .replace(/<style[^>]*>([\s\S]*?)<\/style>/gi, (_match, rules: string) => {
      css.push(rules);
      return "";
    })
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/(<button\b[^>]*?)\sonclick="[^"]*"/gi, "$1");
  return { css: css.join("\n"), html };
}

/** Saves the untouched label. Opened from disk it has no policy, so it is complete as it is. */
function downloadLabel(labelHtml: string, filename: string): void {
  const url = URL.createObjectURL(new Blob([labelHtml], { type: "text/html" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * Shows the label in a new tab, ready to print. Downloads it instead when the browser
 * blocks the tab (common on phones) or is too old for constructed stylesheets.
 */
export function openLabel(labelHtml: string, filename: string): void {
  const win = "adoptedStyleSheets" in document ? window.open("", "_blank") : null;
  if (!win) {
    downloadLabel(labelHtml, filename);
    return;
  }
  const { css, html } = splitLabelHtml(labelHtml);
  const doc = win.document;
  // `write` keeps the label's doctype; a blank tab is otherwise in quirks mode.
  doc.open();
  doc.write(html);
  doc.close();
  // A constructed stylesheet only works in the document whose window created it.
  const sheet = new (win as Window & typeof globalThis).CSSStyleSheet();
  sheet.replaceSync(css);
  doc.adoptedStyleSheets = [sheet];
  doc.querySelector(".toolbar .print")?.addEventListener("click", () => win.print());
  doc.querySelector(".toolbar .dl")?.addEventListener("click", () => downloadLabel(labelHtml, filename));
}
