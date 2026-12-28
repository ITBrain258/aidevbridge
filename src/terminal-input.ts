import { SHIFT_ENTER_SEQUENCE } from "./keymap";

/** Larger input goes out in parts of this size, one after the other
 * (`enqueueInput` below). */
export const INPUT_CHUNK_BYTES = 64 * 1024;

/** How long typed input waits at most for the sign that psmux reads it
 * (`OpenedTerminal` in `commands.rs`), once the channel is attached and has
 * sent output. The first output is the Windows console's own, before psmux
 * runs, so the limit leaves time for a slow start of psmux. Without the sign
 * the input goes out all the same. */
export const INPUT_SIGN_TIMEOUT_MS = 10_000;

/** xterm's answers to a program's questions, as far as no key sends the same:
 * an OSC with a number, a DCS, a `CSI ?` or `CSI >`. A cursor position is
 * not among them, since `CSI 1;2R` is also Shift+F3. */
const TERMINAL_REPLY = /^\x1b(?:\]\d|P[\d>]|\[[?>])/;

/** Input from before the program reads it (`pendingInput` below). */
interface EarlyInput {
  bytes: Uint8Array;
  reply: boolean;
  /** Goes out as a send of its own (ESC CR, see `term.onData`). */
  alone: boolean;
}

/** A `send_input` call that has not gone out yet. All parts of one large
 * input share `burst`: if one fails, the rest are dropped. */
interface InputJob {
  parts: Uint8Array[];
  size: number;
  burst: { failed: boolean };
  mergeable: boolean;
}

/** The parts joined into one array of length `size`. */
function joinBytes(parts: readonly Uint8Array[], size: number): Uint8Array {
  if (parts.length === 1) return parts[0];
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

/** Owns input for one terminal opening. The caller provides the PTY writer
 * and xterm's current mode, which can change before the attach completes. */
export function createTerminalInput(
  send: (bytes: Uint8Array) => Promise<void>,
  report: (error: unknown) => void,
  bracketedPaste: () => boolean,
) {
  let attached = false;
  let closed = false;

  function sendInput(bytes: Uint8Array, burst: { failed: boolean }): Promise<void> {
    if (burst.failed || closed) return Promise.resolve();
    return send(bytes).catch((error: unknown) => {
      burst.failed = true;
      if (!closed) report(error);
    });
  }

  // One `send_input` for a large paste would carry its bytes as a JSON array
  // of numbers, several times their size (8 MB of input became about 33 MB
  // of JSON). Converting it and the IPC call held the page for seconds
  // (measured: about 0.8 s per MB), and with it the input, resizing and
  // closing of every other terminal, although the backend keeps serving the
  // other channels. So input larger than `INPUT_CHUNK_BYTES` goes out in parts,
  // one after the other per terminal: the next part only once the previous
  // one has arrived, and the page gets its turn in between. If a part fails,
  // for example at the backend's deadline because the program does not read
  // its input, the rest of that input is dropped, with one message instead of
  // one per part.
  //
  // Every small input waits for the previous one to arrive, too: Tauri runs
  // each `send_input` as a task of its own, and two in flight at once could
  // overtake each other before they reach the PTY. An Enter before the last
  // characters would run a different command. With nothing in flight, a key
  // goes out at once. What is typed meanwhile is collected by the last
  // waiting job and sent as one call, up to `INPUT_CHUNK_BYTES`.
  const inputQueue: InputJob[] = [];
  let inputRunning = false;

  /** Input that arrives before attaching: keys, and the answers xterm itself
   * gives (to the DA or OSC 10/11 queries that tmux sends when it attaches;
   * xterm 6 does not answer XTVERSION). Pastes never come here (see the
   * `paste` listener below `term.onData`). The backend knows this channel
   * only after its answer to `open_terminal`; a `send_input` before that
   * would fail, and the input would be lost silently. After attaching, the
   * buffer goes out once, in typing order and before anything later
   * (`flushPendingInput`).
   *
   * On a Windows host the keys wait a little longer. psmux's client asks the
   * terminal for its colours when it starts and throws away everything else
   * that arrives until it has the answers; then it turns bracketed paste on.
   * That is the sign (`awaitInputSign`). xterm's answers must not wait for
   * it: psmux waits for them.
   *
   * The buffer has no limit on purpose, since a limit would only add a way to
   * lose part of it. It is dropped, unsent and without a message, when
   * opening fails, on `dispose()`, when the caller locks the input while it
   * is buffered (xterm's answers included) and when the channel is lost.
   * `null` once nothing is buffered any more: input then goes out directly;
   * after a failed opening, nowhere. */
  let pendingInput: EarlyInput[] | null = [];
  let outputSeen = false;
  let inputSignTimer: number | undefined;

  /** Queues input for an attached channel. A small input joins the last
   * waiting job as long as both may be merged and fit together. Input larger
   * than `INPUT_CHUNK_BYTES` and input marked `whole` never join an earlier
   * job or absorb later input. The buffer from before attaching is `whole`,
   * so that its failure does not also drop what is typed after it; so is ESC
   * CR (see `term.onData`). */
  function enqueueInput(encoded: Uint8Array, whole: boolean): void {
    if (encoded.length === 0) return;
    const mergeable = !whole && encoded.length <= INPUT_CHUNK_BYTES;
    const last = inputQueue[inputQueue.length - 1];
    if (mergeable && last?.mergeable && last.size + encoded.length <= INPUT_CHUNK_BYTES) {
      last.parts.push(encoded);
      last.size += encoded.length;
    } else {
      const burst = { failed: false };
      for (let offset = 0; offset < encoded.length; offset += INPUT_CHUNK_BYTES) {
        const part = encoded.subarray(offset, offset + INPUT_CHUNK_BYTES);
        inputQueue.push({ parts: [part], size: part.length, burst, mergeable });
      }
    }
    if (!inputRunning) void drainInput();
  }

  /** Sends the jobs in order, each only after the answer to the previous one.
   * The first goes out still within the call of `enqueueInput`. */
  async function drainInput(): Promise<void> {
    inputRunning = true;
    try {
      for (let job = inputQueue.shift(); job !== undefined; job = inputQueue.shift()) {
        await sendInput(joinBytes(job.parts, job.size), job.burst);
      }
    } finally {
      inputRunning = false;
    }
  }

  /** Buffered input goes out joined, except what has to be a send of its own. */
  function sendEarlyInput(inputs: readonly EarlyInput[]): void {
    let joined: Uint8Array[] = [];
    const send = (): void => {
      enqueueInput(joinBytes(joined, joined.reduce((sum, part) => sum + part.length, 0)), true);
      joined = [];
    };
    for (const { bytes, alone } of inputs) {
      if (alone) send();
      joined.push(bytes);
      if (alone) send();
    }
    send();
  }

  /** The buffer goes out through the queue, so that later keys line up behind
   * it. Nothing is buffered after that. If the input is locked or the channel
   * already closed, the buffer is dropped. */
  function flushPendingInput(): void {
    window.clearTimeout(inputSignTimer);
    const inputs = pendingInput ?? [];
    pendingInput = null;
    if (closed) return;
    sendEarlyInput(inputs);
  }

  /** Sends the buffer once the program on the attached channel reads input
   * (see `pendingInput`). Runs after attaching and after each output, and
   * does nothing once the buffer is gone. */
  function awaitInputSign(): void {
    if (!attached || pendingInput === null) return;
    if (bracketedPaste()) flushPendingInput();
    else if (outputSeen) inputSignTimer ??= window.setTimeout(flushPendingInput, INPUT_SIGN_TIMEOUT_MS);
  }

  return {
    buffering: () => pendingInput !== null,
    write(data: string, text: string) {
      if (closed) return;
      const bytes = new TextEncoder().encode(text);
      const alone = text === SHIFT_ENTER_SEQUENCE;
      // Use the unmodified data. A touch Alt prefix can look like a reply.
      const reply = TERMINAL_REPLY.test(data);
      if (!attached || (pendingInput !== null && !reply)) {
        pendingInput?.push({ bytes, reply, alone });
      } else {
        enqueueInput(bytes, alone);
      }
    },
    attach(waitForSign: boolean) {
      if (closed) return;
      attached = true;
      if (waitForSign && pendingInput !== null) {
        const early = pendingInput;
        pendingInput = early.filter(({ reply }) => !reply);
        sendEarlyInput(early.filter(({ reply }) => reply));
        awaitInputSign();
      } else {
        flushPendingInput();
      }
    },
    output() {
      outputSeen = true;
      awaitInputSign();
    },
    discardPending() {
      pendingInput?.splice(0);
    },
    close() {
      closed = true;
      pendingInput = null;
      inputQueue.length = 0;
      window.clearTimeout(inputSignTimer);
    },
  };
}
