/*
 * LaunchPad board state derived from simulator events.
 *
 * Pure functions shared by the browser and the Node test suite. The board
 * view is a projection of `port-snapshot` and `digital-pin-changed` events
 * emitted by the Renode GPIO model — nothing here decides electrical state
 * on its own.
 */

/** On-board switches: pressing shorts the pin to ground (active-low). */
export const BOARD_INPUTS = Object.freeze({
  SW1: Object.freeze({ port: "F", pin: 4, pinId: "PF4" }),
  SW2: Object.freeze({ port: "F", pin: 0, pinId: "PF0" }),
});

/** ADC input channel (AINn) of each analog-capable pin (TM4C123GH6PM data sheet, Table 13-1). */
export const ANALOG_INPUTS = Object.freeze({
  PE3: 0, PE2: 1, PE1: 2, PE0: 3, PD3: 4, PD2: 5, PD1: 6, PD0: 7, PE5: 8, PE4: 9, PB4: 10, PB5: 11,
});

/** Accepted ranges for externally applied analog values. */
export const ANALOG_LIMITS = Object.freeze({ minVolts: 0, maxVolts: 5.5, minCelsius: -40, maxCelsius: 150 });

/** At most this many groups of pins joined through the circuit (pressed keypad keys) at once (TM4C123GPIO.MaxLinkGroups). */
export const MAX_LINK_GROUPS = 24;

/**
 * Whether these are changes that the circuit makes at the board's pins one after the other, as the simulation takes them
 * (timePasses()): lists of { pin: "PA6", level: "low", "high" or "release" } and { links }, the groups of pins it joins.
 */
export function areCircuitChanges(changes) {
  const isPin = (name) => typeof name === "string" && /^P[A-F][0-7]$/.test(name);
  const areLinks = (groups) => Array.isArray(groups) && groups.length <= MAX_LINK_GROUPS && groups.every((group) => Array.isArray(group) && group.length >= 2 && group.every(isPin))
    && new Set(groups.flat()).size === groups.flat().length;
  return Array.isArray(changes) && changes.length > 0 && changes.every((list) => Array.isArray(list)
    && list.every((change) => (change?.links !== undefined ? areLinks(change.links) : isPin(change?.pin) && ["low", "high", "release"].includes(change.level))));
}

/** On-board RGB LED channels (driven through transistors; HIGH = on). */
export const BOARD_LEDS = Object.freeze({
  red: "PF1",
  blue: "PF2",
  green: "PF3",
});

export const WATCHED_PINS = Object.freeze(["PF0", "PF1", "PF2", "PF3", "PF4"]);

export function createBoardState() {
  return {
    pins: {},
    lastSequence: 0,
    virtualTimeNs: "0",
    fault: null,
  };
}

function setPin(state, pinId, { level, state: pinState, drive, source, pwm }) {
  state.pins[pinId] = { level, state: pinState, drive, ...(source && { source }), ...(pwm && { pwm }) };
}

/** "TIMER1A", the timer half that drives a pin (the `source` of its events), as the course writes it: "Timer1A". */
export const timerName = (source) => source.replace("TIMER", "Timer");

/**
 * Applies one simulator event. Returns true if the board view changed.
 * Events are idempotent by sequence number, so replays are harmless.
 */
export function applyEvent(state, event) {
  if (typeof event?.sequence === "number") {
    if (event.sequence <= state.lastSequence) {
      return false;
    }
    state.lastSequence = event.sequence;
  }
  if (event.virtualTimeNs !== undefined) {
    state.virtualTimeNs = event.virtualTimeNs;
  }

  switch (event.type) {
  case "port-snapshot":
    for (const pin of event.pins ?? []) {
      setPin(state, pin.pinId, pin);
    }
    if (event.cause === "reset" || event.cause === "power-on") {
      state.fault = null;
    }
    return true;
  case "digital-pin-changed":
    setPin(state, event.pin.pinId, event);
    return true;
  case "cpu-fault":
    state.fault = event;
    return true;
  default:
    return false;
  }
}

/** An LED is lit only when its pin is actively driven HIGH by a GPIO output. */
export function isLedOn(state, pinId) {
  const pin = state.pins[pinId];
  return pin?.level === 1 && pin.drive === "output";
}

export function describePin(state, pinId) {
  const pin = state.pins[pinId];
  if (!pin) {
    return { label: "unknown", detail: "no data yet" };
  }
  const label = pin.state === "high" ? "HIGH" : pin.state === "low" ? "LOW" : pin.state === "conflict" ? "CONFLICT" : "FLOATING";
  const detail = {
    output: pin.source ? `${timerName(pin.source)} PWM output` : "GPIO output",
    "pull-up": "internal pull-up",
    "pull-down": "internal pull-down",
    external: "external (switch)",
    "i2c-pull-up": "pull-up on the I2C device",
    echo: "ECHO of the distance sensor",
    conflict: "output vs external",
    none: "not driven",
  }[pin.drive] ?? pin.drive;
  return { label, detail };
}

/** Formats virtual nanoseconds as a human-readable time. */
export function formatVirtualTime(ns) {
  const value = BigInt(ns ?? 0);
  if (value < 1_000_000n) {
    return `${(Number(value) / 1_000).toFixed(1)} µs`;
  }
  if (value < 1_000_000_000n) {
    return `${(Number(value) / 1_000_000).toFixed(3)} ms`;
  }
  return `${(Number(value) / 1_000_000_000).toFixed(3)} s`;
}
