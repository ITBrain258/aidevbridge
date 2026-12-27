import { describe, expect, it, vi } from "vitest";
import { MAX_OPENS_PER_HOST, createOpenQueue, type OpenTicket } from "./terminal-open-queue";

describe("createOpenQueue (spec 2026-10-19 §8.1)", () => {
  it("by default holds at most four opens per key at once", () => {
    expect(MAX_OPENS_PER_HOST).toBe(4);
    const queue = createOpenQueue();
    const tickets = [1, 2, 3, 4, 5].map(() => queue.enter("h", vi.fn()));
    expect(tickets.map((ticket) => ticket.granted)).toEqual([true, true, true, true, false]);
    expect(queue.inFlight("h")).toBe(4);
    expect(queue.waiting("h")).toBe(1);
    // A key nobody has used counts nothing.
    expect(queue.inFlight("unbekannt")).toBe(0);
    expect(queue.waiting("unbekannt")).toBe(0);
  });

  it("grants at once while a slot is free, and never calls onGrant for that", () => {
    const queue = createOpenQueue(2);
    const onA = vi.fn();
    const onB = vi.fn();
    const onC = vi.fn();
    const a = queue.enter("h", onA);
    const b = queue.enter("h", onB);
    const c = queue.enter("h", onC);
    expect([a.granted, b.granted, c.granted]).toEqual([true, true, false]);
    a.release();
    b.release();
    c.release();
    expect(onA).not.toHaveBeenCalled();
    expect(onB).not.toHaveBeenCalled();
    expect(onC).toHaveBeenCalledTimes(1);
    expect(queue.inFlight("h")).toBe(0);
  });

  it("queues from the limit on and grants per key in order of entry", () => {
    const queue = createOpenQueue(1);
    const order: string[] = [];
    const a = queue.enter("h", () => order.push("a"));
    const b = queue.enter("h", () => order.push("b"));
    const c = queue.enter("h", () => order.push("c"));
    const d = queue.enter("h", () => order.push("d"));
    expect(queue.waiting("h")).toBe(3);
    a.release();
    expect(order).toEqual(["b"]);
    expect([b.granted, c.granted, d.granted]).toEqual([true, false, false]);
    b.release();
    c.release();
    expect(order).toEqual(["b", "c", "d"]);
    expect(d.granted).toBe(true);
    expect(queue.inFlight("h")).toBe(1);
    expect(queue.waiting("h")).toBe(0);
  });

  it("uses free host slots in order without letting a delayed replacement block another session", () => {
    const queue = createOpenQueue(2);
    const order: string[] = [];
    const first = queue.enter("h", vi.fn(), "app/s");
    const other = queue.enter("h", vi.fn(), "app/other");
    const second = queue.enter("h", () => order.push("second"), "app/s");
    const third = queue.enter("h", () => order.push("third"), "app/s");
    const foreign = queue.enter("h", () => order.push("foreign"), "default/s");
    other.release();
    expect(order).toEqual(["foreign"]);
    foreign.release();
    expect(queue.inFlight("h")).toBe(1);
    first.release();
    expect(order).toEqual(["foreign", "second"]);
    expect(third.granted).toBe(false);
    second.release();
    expect(order).toEqual(["foreign", "second", "third"]);
    third.release();
    expect(queue.inFlight("h")).toBe(0);
    expect(queue.waiting("h")).toBe(0);
  });

  it("keeps keys apart: a full host holds up no other", () => {
    const queue = createOpenQueue(1);
    const a = queue.enter("h1", vi.fn());
    const onB = vi.fn();
    queue.enter("h1", onB);
    const c = queue.enter("h2", vi.fn());
    expect(c.granted).toBe(true);
    expect(queue.inFlight("h1")).toBe(1);
    expect(queue.inFlight("h2")).toBe(1);
    // A slot freed on one host is never granted to the other.
    c.release();
    expect(onB).not.toHaveBeenCalled();
    expect(queue.inFlight("h2")).toBe(0);
    a.release();
    expect(onB).toHaveBeenCalledTimes(1);
  });

  it("a waiting ticket leaves the queue on release and never gets a slot", () => {
    const queue = createOpenQueue(1);
    const a = queue.enter("h", vi.fn());
    const onB = vi.fn();
    const b = queue.enter("h", onB);
    const onC = vi.fn();
    const c = queue.enter("h", onC);
    b.release();
    expect(queue.waiting("h")).toBe(1);
    expect(queue.inFlight("h")).toBe(1);
    a.release();
    expect(onB).not.toHaveBeenCalled();
    expect(b.granted).toBe(false);
    expect(onC).toHaveBeenCalledTimes(1);
    expect(c.granted).toBe(true);
    expect(queue.inFlight("h")).toBe(1);
    expect(queue.waiting("h")).toBe(0);
  });

  it("when a granted ticket is released, release() itself grants its slot to the next one", () => {
    const queue = createOpenQueue(1);
    const seen: string[] = [];
    const a = queue.enter("h", vi.fn());
    const b: OpenTicket = queue.enter("h", () => {
      // The callback already sees the new state.
      seen.push(`zugeteilt=${b.granted} inFlight=${queue.inFlight("h")} waiting=${queue.waiting("h")}`);
    });
    a.release();
    seen.push("nach release");
    expect(seen).toEqual(["zugeteilt=true inFlight=1 waiting=0", "nach release"]);
    // `granted` stays after the release.
    expect(a.granted).toBe(true);
  });

  it("a second release has no effect, for granted and waiting tickets alike", () => {
    const queue = createOpenQueue(1);
    const a = queue.enter("h", vi.fn());
    const onB = vi.fn();
    const b = queue.enter("h", onB);
    const onC = vi.fn();
    const c = queue.enter("h", onC);
    const onD = vi.fn();
    const d = queue.enter("h", onD);
    a.release();
    a.release();
    expect(onB).toHaveBeenCalledTimes(1);
    expect(onC).not.toHaveBeenCalled();
    expect(queue.inFlight("h")).toBe(1);
    expect(queue.waiting("h")).toBe(2);
    d.release();
    d.release();
    expect(queue.waiting("h")).toBe(1);
    b.release();
    b.release();
    expect(onC).toHaveBeenCalledTimes(1);
    expect(queue.inFlight("h")).toBe(1);
    c.release();
    expect(onD).not.toHaveBeenCalled();
    expect(queue.inFlight("h")).toBe(0);
    expect(queue.waiting("h")).toBe(0);
  });

  it("a callback that enters and frees another slot itself does not break the counters", () => {
    const queue = createOpenQueue(2);
    const a = queue.enter("h", vi.fn());
    const b = queue.enter("h", vi.fn());
    const entered: OpenTicket[] = [];
    const onE = vi.fn();
    // Waiting: c, then d. When c gets its slot, it queues e and releases b.
    const c = queue.enter("h", () => {
      entered.push(queue.enter("h", onE));
      b.release();
    });
    const onD = vi.fn();
    const d = queue.enter("h", onD);
    a.release();
    expect([c.granted, d.granted, entered[0].granted]).toEqual([true, true, false]);
    expect(onD).toHaveBeenCalledTimes(1);
    expect(onE).not.toHaveBeenCalled();
    expect(queue.inFlight("h")).toBe(2);
    expect(queue.waiting("h")).toBe(1);
    c.release();
    expect(onE).toHaveBeenCalledTimes(1);
    expect(queue.inFlight("h")).toBe(2);
    expect(queue.waiting("h")).toBe(0);
    d.release();
    entered[0].release();
    expect(queue.inFlight("h")).toBe(0);
    expect(queue.waiting("h")).toBe(0);
  });

  it("when a callback releases its own slot at once, the next waiting ticket gets it", () => {
    // This is what happens when the caller disposes a view whose slot was
    // just granted.
    const queue = createOpenQueue(1);
    const a = queue.enter("h", vi.fn());
    const b: OpenTicket = queue.enter("h", () => b.release());
    const onC = vi.fn();
    queue.enter("h", onC);
    a.release();
    expect(b.granted).toBe(true);
    expect(onC).toHaveBeenCalledTimes(1);
    expect(queue.inFlight("h")).toBe(1);
    expect(queue.waiting("h")).toBe(0);
  });
});
