import { afterEach, describe, expect, it, vi } from "vitest";
import { openLabel, splitLabelHtml } from "./label-window";

/** Same shape as `renderPackingSlipHtml` in the Delhivery adapter. */
const LABEL = `<!DOCTYPE html>
<html lang="en"><head><title>Label</title>
<style>
  .label{width:100mm}
  @media print{.toolbar{display:none}}
</style></head>
<body><div class="toolbar">
  <button class="print" type="button" onclick="window.print()">Print</button>
  <button class="dl" type="button" id="dlBtn">Download</button>
</div>
<div class="label"><img src="data:image/png;base64,AAAA" alt="AWB 1"><b>1</b></div>
<script>document.getElementById('dlBtn').addEventListener('click', function () {});</script>
</body></html>`;

describe("splitLabelHtml", () => {
  it("leaves nothing in the page that the content security policy refuses", () => {
    const { html } = splitLabelHtml(LABEL);
    expect(html).not.toMatch(/<style|<script|onclick/i);
  });

  it("keeps the doctype, the barcode, the text and the buttons", () => {
    const { html } = splitLabelHtml(LABEL);
    expect(html).toMatch(/^<!DOCTYPE html>/);
    expect(html).toContain('<img src="data:image/png;base64,AAAA" alt="AWB 1"><b>1</b>');
    expect(html).toContain('<button class="print" type="button">Print</button>');
    expect(html).toContain('id="dlBtn"');
  });

  it("returns the label's own CSS, print rules included", () => {
    const { css } = splitLabelHtml(LABEL);
    expect(css).toContain(".label{width:100mm}");
    expect(css).toContain("@media print{.toolbar{display:none}}");
  });
});

describe("openLabel", () => {
  afterEach(() => vi.unstubAllGlobals());

  function browser(tabOpens: boolean) {
    const clicks: Record<string, () => void> = {};
    const replaceSync = vi.fn();
    const anchor = { href: "", download: "", click: vi.fn(), remove: vi.fn() };
    const tab = {
      document: {
        open: vi.fn(),
        write: vi.fn(),
        close: vi.fn(),
        adoptedStyleSheets: [] as unknown[],
        querySelector: (selector: string) => ({
          addEventListener: (_event: string, handler: () => void) => (clicks[selector] = handler),
        }),
      },
      CSSStyleSheet: class {
        replaceSync = replaceSync;
      },
      print: vi.fn(),
    };
    vi.stubGlobal("window", { open: vi.fn(() => (tabOpens ? tab : null)) });
    vi.stubGlobal("document", {
      adoptedStyleSheets: [],
      createElement: () => anchor,
      body: { appendChild: vi.fn() },
    });
    return { tab, clicks, replaceSync, anchor };
  }

  it("applies the CSS as a stylesheet of the new tab and wires both buttons", () => {
    const { tab, clicks, replaceSync, anchor } = browser(true);
    openLabel(LABEL, "label.html");
    expect(replaceSync).toHaveBeenCalledWith(expect.stringContaining(".label{width:100mm}"));
    expect(tab.document.adoptedStyleSheets).toHaveLength(1);
    expect(tab.document.write).toHaveBeenCalledWith(expect.not.stringContaining("<style"));
    clicks[".toolbar .print"]!();
    expect(tab.print).toHaveBeenCalledTimes(1);
    expect(anchor.click).not.toHaveBeenCalled();
    clicks[".toolbar .dl"]!();
    expect(anchor.download).toBe("label.html");
    expect(anchor.click).toHaveBeenCalledTimes(1);
  });

  it("downloads the label when the browser blocks the tab", () => {
    const { anchor } = browser(false);
    openLabel(LABEL, "label.html");
    expect(anchor.click).toHaveBeenCalledTimes(1);
  });
});
