import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HoldToTalkButton } from "./HoldToTalkButton.js";

afterEach(() => {
  cleanup();
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
});

describe("HoldToTalkButton", () => {
  it("ends muted on rapid press-and-release and ignores stray second-finger touches", () => {
    const onTransmitChange = vi.fn();
    render(<HoldToTalkButton isTransmitting={false} onTransmitChange={onTransmitChange} />);

    const button = screen.getByRole("button");

    // Primary finger presses
    fireEvent.pointerDown(button, { pointerId: 1, pointerType: "touch", button: 0 });
    expect(onTransmitChange).toHaveBeenNthCalledWith(1, true);

    // Stray second finger presses and lifts — must be ignored while finger 1 is active
    fireEvent.pointerDown(button, { pointerId: 2, pointerType: "touch", button: 0 });
    fireEvent.pointerUp(button, { pointerId: 2, pointerType: "touch", button: 0 });
    expect(onTransmitChange).toHaveBeenCalledTimes(1);

    // Primary finger lifts — must immediately mute
    fireEvent.pointerUp(button, { pointerId: 1, pointerType: "touch", button: 0 });
    expect(onTransmitChange).toHaveBeenNthCalledWith(2, false);
    expect(onTransmitChange).toHaveBeenCalledTimes(2);
  });

  it("suppresses mobile long-press context menu without cutting an active hold", () => {
    const onTransmitChange = vi.fn();
    render(<HoldToTalkButton isTransmitting={true} onTransmitChange={onTransmitChange} />);

    const button = screen.getByRole("button");
    fireEvent.pointerDown(button, { pointerId: 1, pointerType: "touch", button: 0 });
    expect(onTransmitChange).toHaveBeenCalledTimes(1);
    expect(onTransmitChange).toHaveBeenNthCalledWith(1, true);

    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    button.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    // Hold must remain active — no mute emitted on contextmenu.
    expect(onTransmitChange).toHaveBeenCalledTimes(1);

    // Releasing the finger afterward still mutes cleanly.
    fireEvent.pointerUp(button, { pointerId: 1, pointerType: "touch", button: 0 });
    expect(onTransmitChange).toHaveBeenCalledTimes(2);
    expect(onTransmitChange).toHaveBeenNthCalledWith(2, false);
  });

  it("prevents default on non-passive touchstart when enabled to block iOS selection/callout", () => {
    const onTransmitChange = vi.fn();
    const { rerender } = render(
      <HoldToTalkButton isTransmitting={false} onTransmitChange={onTransmitChange} />
    );

    const button = screen.getByRole("button");
    const enabledTouch = new Event("touchstart", { bubbles: true, cancelable: true });
    button.dispatchEvent(enabledTouch);
    expect(enabledTouch.defaultPrevented).toBe(true);

    rerender(
      <HoldToTalkButton disabled isTransmitting={false} onTransmitChange={onTransmitChange} />
    );
    const disabledTouch = new Event("touchstart", { bubbles: true, cancelable: true });
    button.dispatchEvent(disabledTouch);
    expect(disabledTouch.defaultPrevented).toBe(false);
  });

  it("forces mute idempotently on pointerCancel, lostPointerCapture, blur, and visibilitychange", () => {
    const onTransmitChange = vi.fn();
    render(<HoldToTalkButton isTransmitting={false} onTransmitChange={onTransmitChange} />);

    const button = screen.getByRole("button");

    // pointerCancel
    fireEvent.pointerDown(button, { pointerId: 1, pointerType: "touch", button: 0 });
    fireEvent.pointerCancel(button, { pointerId: 1, pointerType: "touch" });
    expect(onTransmitChange).toHaveBeenLastCalledWith(false);

    // window blur
    fireEvent.pointerDown(button, { pointerId: 2, pointerType: "touch", button: 0 });
    fireEvent.blur(window);
    expect(onTransmitChange).toHaveBeenLastCalledWith(false);

    // document visibilitychange -> hidden
    fireEvent.pointerDown(button, { pointerId: 3, pointerType: "touch", button: 0 });
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    fireEvent(document, new Event("visibilitychange"));
    expect(onTransmitChange).toHaveBeenLastCalledWith(false);

    // Duplicate blur after already muted must not emit redundant false
    const callCountAfterHidden = onTransmitChange.mock.calls.length;
    fireEvent.blur(window);
    expect(onTransmitChange).toHaveBeenCalledTimes(callCountAfterHidden);
  });

  it("ignores premature lostPointerCapture during touch holds and supports touchstart/touchend fallback", () => {
    const onTransmitChange = vi.fn();
    render(<HoldToTalkButton isTransmitting={false} onTransmitChange={onTransmitChange} />);

    const button = screen.getByRole("button");

    // Touch hold starts -> premature lostPointerCapture on touch must NOT cancel hold
    fireEvent.pointerDown(button, { pointerId: 7, pointerType: "touch", button: 0 });
    expect(onTransmitChange).toHaveBeenLastCalledWith(true);
    fireEvent.lostPointerCapture(button, { pointerId: 7, pointerType: "touch" });
    expect(onTransmitChange).toHaveBeenCalledTimes(1);

    // Releasing touch ends transmit cleanly
    fireEvent.pointerUp(button, { pointerId: 7, pointerType: "touch" });
    expect(onTransmitChange).toHaveBeenLastCalledWith(false);
    expect(onTransmitChange).toHaveBeenCalledTimes(2);

    // Pure touchstart -> touchend fallback (without pointerdown) transmits & releases cleanly
    const ts = new Event("touchstart", { bubbles: true, cancelable: true });
    button.dispatchEvent(ts);
    expect(ts.defaultPrevented).toBe(true);
    expect(onTransmitChange).toHaveBeenLastCalledWith(true);

    button.dispatchEvent(new Event("touchend", { bubbles: true }));
    expect(onTransmitChange).toHaveBeenLastCalledWith(false);
  });
});
