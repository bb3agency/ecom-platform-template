import { createElement, type ComponentProps } from "react";
import { ErrorBoundary } from "next/dist/client/components/error-boundary";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { expect, it, vi } from "vitest";

import { mount } from "./test/mini-dom";
import GlobalError from "@/app/error";

it('asks the server for the page again on "Try again" (F9-1)', async () => {
  let answer: "fails" | "works" = "fails";
  const refresh = vi.fn(() => {
    answer = "works";
  });
  const Page = () => {
    if (answer === "fails") throw new Error("the server answered 500");
    return createElement("h1", null, "Honey");
  };
  const boundary = { errorComponent: GlobalError } as unknown as ComponentProps<typeof ErrorBoundary>;
  // Next.js's own error boundary, which draws app/error.tsx in the running shop.
  const Shop = () =>
    createElement(
      AppRouterContext.Provider,
      { value: { refresh } as unknown as AppRouterInstance },
      createElement(ErrorBoundary, boundary, createElement(Page)),
    );
  const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const page = await mount(Shop, {});
  expect(page.text()).toContain("Something went wrong");

  await page.click("Try again");

  expect(refresh).toHaveBeenCalledTimes(1);
  expect(page.text()).toBe("Honey");
  await page.unmount();
  quiet.mockRestore();
});
