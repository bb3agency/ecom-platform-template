import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DataTable } from "@/components/ui/console";

const render = (rowHref?: (row: { id: string }) => string) =>
  renderToStaticMarkup(
    createElement(DataTable<{ id: string }>, {
      rows: [{ id: "o1" }],
      rowKey: (row) => row.id,
      rowHref,
      columns: [
        { key: "pick", header: "Pick", cell: () => createElement("input", { type: "checkbox" }) },
        { key: "total", header: "Total", cell: () => "₹10" },
        { key: "menu", header: "Menu", cell: () => createElement("button", { type: "button" }, "More") },
      ],
    }),
  );

const desktopCells = (html: string) => html.match(/<td[\s\S]*?<\/td>/g) ?? [];

describe("table rows that open a record", () => {
  it("open it from every cell, with one link per row in the tab order", () => {
    const cells = desktopCells(render((row) => `/admin/orders/${row.id}`));
    expect(cells).toHaveLength(3);
    const links = cells.map((cell) => /<a[^>]*>/.exec(cell)?.[0] ?? "");
    for (const link of links) {
      expect(link).toContain('href="/admin/orders/o1"');
      expect(link).toContain("absolute inset-0");
    }
    expect(links[0]).not.toContain("tabindex");
    expect(links[0]).toContain("aria-label");
    for (const link of links.slice(1)) {
      expect(link).toContain('tabindex="-1"');
      expect(link).toContain('aria-hidden="true"');
    }
  });

  it("keep checkboxes and row menus above the row link", () => {
    const cells = desktopCells(render((row) => `/admin/orders/${row.id}`));
    for (const cell of [cells[0], cells[2]]) {
      // The control comes after the link and takes its own clicks.
      expect(cell).toMatch(/<\/a><div class="relative pointer-events-none[^"]*\[&amp;_button\]:pointer-events-auto[^"]*\[&amp;_input\]:pointer-events-auto/);
    }
  });

  it("have no links when the table has no record to open", () => {
    expect(render()).not.toContain("<a");
  });
});
