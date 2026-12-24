import { expect, it, vi } from "vitest";

import { mount } from "./test/mini-dom";
import { OpsDashboard } from "@/components/ops/OpsDashboard";

vi.mock("@/components/ops/use-ops-overview", () => ({
  useOpsOverview: () => ({
    error: null,
    loading: false,
    refreshing: false,
    reload: async () => undefined,
    overview: {
      loadShed: { mode: "normal", phase: null, activatedAt: null },
      config: { missingRequiredKeys: [], restartPendingKeys: [] },
      queues: { deadLetterTotal: 3, items: [{ name: "refunds", failed: 1 }, { name: "notifications", failed: 2 }] },
      audit: { failedLast24h: 0, total24h: 0, recent: [] },
      people: {
        operatorsActive: 1, operatorsTotal: 1, merchantAdminsActive: 1, merchantAdminsTotal: 1,
        pendingOpsInvites: 0, pendingAdminInvites: 0,
      },
    },
  }),
}));
vi.mock("next/link", async () => {
  const React = await import("react");
  return { default: ({ children, ...props }: Record<string, unknown>) => React.createElement("a", props, children as never) };
});

it("counts a job that failed for good once, although it is in its own queue and in the dead-letter queue", async () => {
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"));
  const page = await mount(OpsDashboard, {});
  expect(page.text()).toContain("Failed background jobs33 in dead-letter queue");
});
