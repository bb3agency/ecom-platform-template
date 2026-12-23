import { act, createElement, useState, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it } from "vitest";

import { mount } from "./test/mini-dom";
import "./test/browser-storage";
import { AccountScope } from "@/components/auth/AccountScope";
import { useAuthStore } from "@/stores/auth";
import type { User } from "@/types/user";

const tokenOf = (sub: string) => `h.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.s`;
const user = (id: string): User => ({ id, email: null, phone: null, firstName: null, lastName: null, isVerified: true });
const signIn = (id: string) => act(async () => useAuthStore.getState().setSession(tokenOf(id), user(id)));
const signOut = () => act(async () => useAuthStore.getState().clearSession());

let started = 0;
/** Shows which start of the page this is; a page that starts again loses what was typed in it. */
const Page = () => createElement("p", null, `start ${useState(() => (started += 1))[0]}`);
const Scoped = () => createElement(AccountScope, null as never, createElement(Page) as ReactNode);

let page: Awaited<ReturnType<typeof mount>>;
beforeEach(async () => {
  started = 0;
  useAuthStore.setState({ accessToken: null, user: null });
  page = await mount(Scoped, {});
});
afterEach(() => page.unmount());

it("keeps the page for a guest who signs in, and for the same customer signing in again", async () => {
  await signIn("u1");
  await signOut();
  await signIn("u1");
  expect(page.text()).toBe("start 1");
});

it("starts the page again for another customer, also after a signed-out moment", async () => {
  await signIn("u1");
  await signIn("u2");
  expect(page.text()).toBe("start 2");
  await signOut();
  expect(page.text()).toBe("start 2");
  await signIn("u1");
  expect(page.text()).toBe("start 3");
});

it("does so as soon as the token is another customer's, before the profile is loaded", async () => {
  await signIn("u1");
  await act(async () => useAuthStore.getState().setAccessToken(tokenOf("u2")));
  expect(useAuthStore.getState().user).toBeNull();
  expect(page.text()).toBe("start 2");
  await signIn("u2");
  expect(page.text()).toBe("start 2");
});
