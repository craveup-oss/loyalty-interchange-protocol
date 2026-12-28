import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SettingsTyping } from "../page-context.js";
import type { KeyState } from "./ai.js";
import { KeyField } from "./KeyField.js";
import { AiDestinations, AiSaves, createSaveQueue, type Destination, type Destinations } from "./saves.js";

// There is no browser here. Effects are run once, at render, so the field's ties to the page can be looked at.
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  const useEffect = (effect: () => unknown): void => { effect(); };
  return { ...react, default: { ...react, useEffect, useLayoutEffect: () => undefined }, useEffect, useLayoutEffect: () => undefined };
});

const A: Destination = { provider: "openai-compatible", address: "https://a.example.test/v1" };
const B: Destination = { provider: "openai-compatible", address: "https://b.example.test/v1" };
const KEY = ["example", "key", "0001"].join("-");
const ENTER: KeyState = { mode: "enter", line: "No key saved." };

type Props = Record<string, unknown>;

/** Every element the field drew, by walking what it returned. */
function drawn(node: ReactNode, found: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) for (const child of node) drawn(child as ReactNode, found);
  else if (node && typeof node === "object" && "props" in node) {
    found.push(node);
    drawn((node.props as { children?: ReactNode }).children, found);
  }
  return found;
}

function render() {
  const world = { screen: A, label: [] as string[], notes: [] as string[], sent: [] as unknown[], elements: [] as ReactElement[] };
  const queue = createSaveQueue();
  const listeners = new Set<() => void>();
  const destinations: Destinations = {
    onScreen: () => world.screen,
    saved: () => world.screen,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }
  };
  function Probe() {
    const tree = KeyField({
      state: ENTER,
      note: "",
      onNote: (note) => { world.notes.push(note); },
      onHeld: () => undefined,
      onSave: async (value) => { world.sent.push(value); }
    });
    world.elements = drawn(tree);
    return tree;
  }
  renderToStaticMarkup(
    createElement(SettingsTyping.Provider, { value: (step) => { world.label.push(step); } },
      createElement(AiSaves.Provider, { value: queue },
        createElement(AiDestinations.Provider, { value: destinations }, createElement(Probe))))
  );
  const props = (type: string): Props => world.elements.find((element) => element.type === type)!.props as Props;
  return { world, queue, listeners, props };
}

describe("the API key field, drawn", () => {
  it("has an input that only types: leaving it, the form or anything else in the field sends nothing", () => {
    const { world, props } = render();
    const handlers = (type: string) => Object.keys(props(type)).filter((name) => name.startsWith("on")).sort();
    expect(handlers("input")).toEqual(["onChange"]);
    expect(props("input")["readOnly"]).toBe(false);
    expect(handlers("form")).toEqual(["onBlur", "onSubmit"]);

    (props("input")["onChange"] as (event: unknown) => void)({ target: { value: KEY } });
    const leaving = { target: { isConnected: true, value: KEY }, currentTarget: { contains: () => false }, relatedTarget: null };
    const onLeave = world.elements.flatMap((element) => {
      const all = element.props as Props;
      return ["onBlur", "onBlurCapture", "onFocusOut", "onMouseLeave", "onPointerLeave"].flatMap((name) => (typeof all[name] === "function" ? [all[name] as (event: unknown) => void] : []));
    });
    // The form's own onBlur, which only notes where focus went.
    expect(onLeave).toHaveLength(1);
    for (const leave of onLeave) leave(leaving);
    expect(world.sent).toEqual([]);
  });

  it("holds back the list and the test, turns the page's label, and is cleared when the screen shows another address", async () => {
    const { world, queue, listeners, props } = render();
    (props("input")["onChange"] as (event: unknown) => void)({ target: { value: KEY } });

    expect(world.label).toEqual(["held"]);
    expect(await queue.settle()).toBe("Save the API key first.");
    expect(world.sent).toEqual([]);

    expect(listeners.size).toBe(1);
    world.screen = B;
    for (const listener of listeners) listener();
    expect(world.label).toEqual(["held", "released"]);
    expect(world.notes.at(-1)).toBe("The server address changed, so the key you typed was cleared. Enter the key for this address.");
    expect(await queue.settle()).toBeUndefined();
  });
});
