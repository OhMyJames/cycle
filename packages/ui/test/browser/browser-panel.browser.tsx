import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { summary } from "../fake-bridge.ts";
import { mountApp } from "./mount.tsx";
import { openPanel } from "./panel.ts";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const mount = async (loads: (url: string) => boolean = () => true) => {
  const app = await mountApp(
    {},
    {
      configure: (script) => {
        script.bridge.sessions = async () => [{ ...summary("s1"), title: "first" }];
        script.bridge.browserLoad = async (url: string) => {
          script.calls.push(["browserLoad", url]);
          return loads(url);
        };
      },
    },
  );
  await app.user.click(await screen.findByRole("option", { name: /first/ }));
  const panel = await openPanel(app.user);
  await app.user.click(within(panel).getByRole("button", { name: "Open a tab" }));
  await app.user.click(await screen.findByRole("menuitem", { name: "Browser" }));
  return app;
};

const loadsOf = (app: Awaited<ReturnType<typeof mount>>) =>
  app.calls.filter(([name]) => name === "browserLoad").map(([, url]) => url);

test("an empty browser says what it is for, and back and forward cannot be pressed", async () => {
  await mount();
  expect(await screen.findByText("Preview a page on this computer")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Back" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("button", { name: "Forward" }).hasAttribute("disabled")).toBe(true);
});

test("a localhost address typed without a scheme asks main to load it as http", async () => {
  const app = await mount();
  await app.user.type(screen.getByRole("textbox", { name: "Address" }), "localhost:3000{Enter}");
  await waitFor(() => expect(loadsOf(app)).toEqual(["http://localhost:3000"]));
  expect(screen.queryByText("Only localhost can be opened here")).toBeNull();
});

test("a refused address shows why and how on, and typing again clears it", async () => {
  const app = await mount(() => false);
  const box = screen.getByRole("textbox", { name: "Address" });
  await app.user.type(box, "https://example.com{Enter}");
  expect(await screen.findByText("Only localhost can be opened here")).toBeTruthy();
  await app.user.type(box, "x");
  await waitFor(() => expect(screen.queryByText("Only localhost can be opened here")).toBeNull());
});

test("the page is hidden when there is nothing to show, and when the tab is left", async () => {
  const app = await mount();
  const shown = () => app.calls.filter(([name]) => name === "browserShow").map(([, b]) => b);
  await waitFor(() => expect(shown().at(-1)).toBeNull());
  await app.user.click(screen.getByRole("tab", { name: "Overview" }));
  await waitFor(() => expect(shown().at(-1)).toBeNull());
});
