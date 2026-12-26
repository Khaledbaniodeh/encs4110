/*
 * Logic-level circuit evaluation for wired external parts (decision D-012:
 * logical electrical model, not SPICE).
 *
 * Nets are built from wires plus each part's internal connections:
 *   - strong links: wires, closed pushbuttons, board-internal shorts
 *     (all GND pins, R9/R10 between PD0-PB6 and PD1-PB7), breadboard strips,
 *     and pins plugged into a breadboard hole (pluggedPins)
 *   - weak links:   resistors, and an encoder module's pull-ups (pass a logic level, but lose to a strong one)
 *
 * Inputs to this module come from the simulator: the resolved state of each
 * TM4C123 pin as reported by the Renode GPIO model. Outputs are
 *   - which external LEDs (and segments of a 7-segment display, colors of an RGB LED) are lit, and why,
 *   - what each H-bridge puts on its outputs and how that drives each DC motor (D-051),
 *   - the voltage across each buzzer (D-054), and
 *   - which external levels must be driven onto board GPIO inputs.
 * The browser applies the latter through the orchestrator's input API, so
 * firmware sees them through the real GPIO model.
 *
 * Board GPIOs joined through a held keypad key or an ON DIP switch are the exception: the page
 * learns of a GPIO output change only after the simulator has moved on, too
 * late for a loop that drives a row and reads the columns at once. Their
 * groups (`links`) go to the GPIO model, which resolves them as the firmware
 * reads, and the page leaves their GPIO-to-GPIO levels out of `boardInputs`.
 *
 * Pure module — no DOM access.
 */
import { splitEndpoint } from "./diagram.js";
import { partToWorld } from "./geometry.js";

/** A world point as a map key, to 0.01 unit (parts snap to the 9.6-unit grid). */
const spot = ({ x, y }) => `${Math.round(x * 100)},${Math.round(y * 100)}`;

/**
 * Pins plugged into a breadboard: every pin of another part that sits exactly
 * on a hole, as [pin, hole] endpoints ("lcd1:V0", "bb1:j3"). Moving the part
 * off the holes unplugs it. The LaunchPad and breadboards never plug in.
 */
export function pluggedPins(diagram, catalog) {
  const holes = new Map();
  for (const part of diagram.parts) {
    const definition = catalog[part.type];
    if (definition?.kind === "breadboard") {
      for (const pin of definition.pins) {
        holes.set(spot(partToWorld(pin, part, definition.size)), `${part.id}:${pin.name}`);
      }
    }
  }
  const plugged = [];
  if (!holes.size) {
    return plugged;
  }
  for (const part of diagram.parts) {
    const definition = catalog[part.type];
    if (!definition || definition.kind === "breadboard" || definition.kind === "board") {
      continue;
    }
    for (const pin of definition.pins) {
      const hole = holes.get(spot(partToWorld(pin, part, definition.size)));
      if (hole) {
        plugged.push([`${part.id}:${pin.name}`, hole]);
      }
    }
  }
  return plugged;
}

class UnionFind {
  #parent = new Map();

  find(node) {
    if (!this.#parent.has(node)) {
      this.#parent.set(node, node);
    }
    let root = node;
    while (this.#parent.get(root) !== root) {
      root = this.#parent.get(root);
    }
    let current = node;
    while (this.#parent.get(current) !== root) {
      const next = this.#parent.get(current);
      this.#parent.set(current, root);
      current = next;
    }
    return root;
  }

  union(a, b) {
    const rootA = this.find(a);
    const rootB = this.find(b);
    if (rootA !== rootB) {
      this.#parent.set(rootA, rootB);
    }
  }

  groups(nodes) {
    const groups = new Map();
    for (const node of nodes) {
      const root = this.find(node);
      if (!groups.has(root)) {
        groups.set(root, []);
      }
      groups.get(root).push(node);
    }
    return groups;
  }
}

const node = (partId, pin) => `${partId}:${pin}`;

/** The board's supply pins, in volts. */
export const SUPPLY_VOLTS = Object.freeze({ "3.3V": 3.3, "5V": 5.0 });

/** The voltage a DC motor turns at full speed with: the board's 5 V. */
export const MOTOR_RATED_VOLTS = 5;

/**
 * @param diagram   normalized diagram
 * @param catalog   part catalog: { [type]: { pins, links?(part, inputs), role?(pin) } }
 * @param inputs    { pressed: Set<partId>, turned?: Map<partId, number> } — external pushbuttons currently held, and how far
 *                  rotary encoders are turned (quarter steps, encoderContacts())
 */
export function buildNets(diagram, catalog, inputs = { pressed: new Set() }) {
  const strong = new UnionFind();
  const weak = new UnionFind();
  const nodes = new Set();
  const resistors = [];

  for (const part of diagram.parts) {
    const definition = catalog[part.type];
    for (const pin of definition.pins) {
      nodes.add(node(part.id, pin.name));
      strong.find(node(part.id, pin.name));
      weak.find(node(part.id, pin.name));
    }
    for (const link of definition.links?.(part, inputs) ?? []) {
      const a = node(part.id, link.a);
      const b = node(part.id, link.b);
      weak.union(a, b);
      if (link.strength === "weak") {
        resistors.push([a, b]);
      } else {
        strong.union(a, b);
      }
    }
  }
  for (const [from, to] of diagram.connections) {
    if (splitEndpoint(from) && splitEndpoint(to)) {
      strong.union(from, to);
      weak.union(from, to);
    }
  }
  for (const [pin, hole] of pluggedPins(diagram, catalog)) {
    strong.union(pin, hole);
    weak.union(pin, hole);
  }
  return { strong, weak, resistors, nodes: [...nodes] };
}

/**
 * Classifies what drives a set of nodes.
 * `pinStates` maps GPIO names ("PF1") to { level, drive } from board-state, and
 * the outputs of the H-bridges ("drv1:1Y") to the same (compileDrives()).
 */
function sources(members, diagram, catalog, pinStates, exclude = null, ignoreGpio = false) {
  const found = { high: [], low: [] };
  for (const member of members) {
    if (member === exclude) {
      continue;
    }
    const { partId, pin } = splitEndpoint(member);
    const part = diagram.parts.find((p) => p.id === partId);
    const definition = catalog[part.type];
    const role = definition.role?.(pin);
    if (!role) {
      continue;
    }
    if (role.kind === "power") {
      found.high.push(member);
    } else if (role.kind === "ground") {
      found.low.push(member);
    } else if (role.kind === "gpio" && !ignoreGpio) {
      const state = pinStates[role.gpio];
      if (state?.drive === "output" && state.level === 1) {
        found.high.push(member);
      } else if (state?.drive === "output" && state.level === 0) {
        found.low.push(member);
      }
    } else if (role.kind === "driver") {
      const level = pinStates[member]?.level;
      if (level === 1) {
        found.high.push(member);
      } else if (level === 0) {
        found.low.push(member);
      }
    }
  }
  return found;
}

function netLevel(nets, member, diagram, catalog, pinStates, exclude, ignoreGpio = false) {
  const strongMembers = membersOf(nets.strong, nets.nodes, member);
  const strongSources = sources(strongMembers, diagram, catalog, pinStates, exclude, ignoreGpio);
  if (strongSources.high.length && strongSources.low.length) {
    return { level: null, strength: "strong", short: true, sources: strongSources };
  }
  if (strongSources.high.length || strongSources.low.length) {
    return { level: strongSources.high.length ? 1 : 0, strength: "strong", short: false, sources: strongSources };
  }
  const weakMembers = membersOf(nets.weak, nets.nodes, member);
  const weakSources = sources(weakMembers, diagram, catalog, pinStates, exclude, ignoreGpio);
  if (weakSources.high.length && weakSources.low.length) {
    return { level: null, strength: "weak", short: false, contention: true, sources: weakSources };
  }
  if (weakSources.high.length || weakSources.low.length) {
    return { level: weakSources.high.length ? 1 : 0, strength: "weak", short: false, sources: weakSources };
  }
  return { level: null, strength: "none", short: false, sources: weakSources };
}

/** Each net's members (in node order), worked out once per build: a breadboard adds 400 nodes. */
const netGroups = new WeakMap();

function membersOf(unionFind, nodes, member) {
  return netGroupsOf(unionFind, nodes).get(unionFind.find(member)) ?? [];
}

/**
 * The level that reaches a net, not driven itself, through the resistors on it. A net with a supply or an output on it
 * ends the way: two lines pulled up to the same 3.3V do not reach each other, whatever one of them is tied to. Only a
 * net with nothing but resistors on it passes the way on. null: nothing drives the net, or HIGH and LOW both do.
 */
function pulledLevel(nets, member, diagram, catalog, pinStates, exclude, ignoreGpio) {
  const found = { high: [], low: [] };
  const start = nets.strong.find(member);
  const seen = new Set([start]);
  const ways = [start];
  while (ways.length) {
    const here = ways.pop();
    for (const [a, b] of nets.resistors) {
      const [from, to] = [nets.strong.find(a), nets.strong.find(b)];
      const next = from === here ? to : to === here ? from : null;
      if (next === null || seen.has(next)) {
        continue;
      }
      seen.add(next);
      const { high, low } = sources(membersOf(nets.strong, nets.nodes, next), diagram, catalog, pinStates, exclude, ignoreGpio);
      found.high.push(...high);
      found.low.push(...low);
      if (!high.length && !low.length) {
        ways.push(next);
      }
    }
  }
  const level = found.high.length && !found.low.length ? 1 : found.low.length && !found.high.length ? 0 : null;
  return { level, strength: "weak", short: false, contention: level === null, sources: found };
}

/** Parts whose closed contacts join GPIOs for the GPIO model: a held keypad key, an ON DIP switch. */
const SWITCH_KINDS = new Set(["keypad", "dip-switch"]);

/**
 * Board GPIO pins joined through a held keypad key or an ON DIP switch: the pin names of every
 * strong net that joins two or more board GPIOs and passes through a keypad or a DIP switch,
 * as groups for the GPIO model ([["PE1", "PC6"]]), sorted so that equal
 * circuits give equal groups.
 */
export function linkedGpioGroups(diagram, catalog, nets) {
  const groups = [];
  for (const members of netGroupsOf(nets.strong, nets.nodes).values()) {
    const gpios = new Set();
    let switched = false;
    for (const member of members) {
      const { partId, pin } = splitEndpoint(member);
      const definition = catalog[diagram.parts.find((p) => p.id === partId).type];
      switched ||= SWITCH_KINDS.has(definition.kind);
      const role = definition.role?.(pin);
      if (role?.kind === "gpio") {
        gpios.add(role.gpio);
      }
    }
    if (switched && gpios.size >= 2) {
      groups.push([...gpios].sort());
    }
  }
  return groups.sort((a, b) => a[0].localeCompare(b[0]));
}

/** The warning of an LED that a pin or a supply drives straight. */
export const NO_RESISTOR = "No series resistor: a real LED would draw excessive current.";

/** An LED's state from the levels of its anode and cathode nets (netLevel): lit when forward biased. */
function diodeState(anode, cathode) {
  const on = anode.level === 1 && cathode.level === 0;
  let reason;
  if (on) {
    reason = "forward biased";
  } else if (anode.level === null && cathode.level === null) {
    reason = "not connected to a driven net";
  } else if (anode.level !== 1) {
    reason = anode.level === 0 ? "anode is LOW" : "anode is not driven HIGH";
  } else {
    reason = cathode.level === 1 ? "cathode is HIGH" : "cathode is not connected to LOW/GND";
  }
  const entry = { on, reason };
  if (on && anode.strength === "strong" && cathode.strength === "strong") {
    entry.warning = NO_RESISTOR;
  }
  return entry;
}

function netGroupsOf(unionFind, nodes) {
  if (!netGroups.has(unionFind)) {
    netGroups.set(unionFind, unionFind.groups(nodes));
  }
  return netGroups.get(unionFind);
}

/** A net's fixed sources (power, ground) and the GPIOs (and H-bridge outputs) on it, strong and weak, as netLevel() weighs them. */
function netDrivers(nets, member, diagram, catalog) {
  const side = (unionFind) => {
    const found = { power: 0, ground: 0, gpios: [] };
    for (const at of membersOf(unionFind, nets.nodes, member)) {
      const { partId, pin } = splitEndpoint(at);
      const role = catalog[diagram.parts.find((p) => p.id === partId).type].role?.(pin);
      if (role?.kind === "power") {
        found.power++;
      } else if (role?.kind === "ground") {
        found.ground++;
      } else if (role?.kind === "gpio") {
        found.gpios.push(role.gpio);
      } else if (role?.kind === "driver") {
        found.gpios.push(at);
      }
    }
    return found;
  };
  return { strong: side(nets.strong), weak: side(nets.weak) };
}

/** netLevel()'s level (1, 0 or null) of a net from its drivers (netDrivers) and the pin states. */
function driversLevel(drivers, pinStates) {
  for (const side of [drivers.strong, drivers.weak]) {
    let high = side.power;
    let low = side.ground;
    for (const gpio of side.gpios) {
      const state = pinStates[gpio];
      if (state?.drive === "output") {
        high += state.level === 1 ? 1 : 0;
        low += state.level === 0 ? 1 : 0;
      }
    }
    if (high || low) {
      return high && low ? null : high ? 1 : 0;
    }
  }
  return null;
}

/** The fixed voltages wired straight to a pin, each once: 5 or 3.3 from a supply pin, 0 from GND. */
function voltsAt(nets, member, diagram, catalog) {
  const volts = new Set();
  for (const at of membersOf(nets.strong, nets.nodes, member)) {
    const { partId, pin } = splitEndpoint(at);
    const role = catalog[diagram.parts.find((p) => p.id === partId).type].role?.(pin);
    if (role?.kind === "ground") {
      volts.add(0);
    } else if (role?.kind === "power" && SUPPLY_VOLTS[role.net] !== undefined) {
      volts.add(SUPPLY_VOLTS[role.net]);
    }
  }
  return [...volts];
}

/** Why an H-bridge has no power (null: it has), and the voltage its outputs switch. */
function bridgePower(nets, part, definition, diagram, catalog) {
  const at = (pin) => voltsAt(nets, node(part.id, pin), diagram, catalog);
  const ground = at(definition.ground.pin);
  if (ground.some((volts) => volts !== 0)) {
    return { volts: null, problem: "a GND pin is wired to a supply (short circuit)" };
  }
  for (const { pin, number, minVolts, maxVolts, purpose } of definition.supplies) {
    const volts = at(pin);
    const name = `${pin} (pin ${number}, ${purpose})`;
    if (volts.includes(0)) {
      return { volts: null, problem: volts.length > 1 ? `${name} is wired to a supply and to GND (short circuit)` : `${name} is wired to GND, not to a supply` };
    }
    if (volts.length !== 1) {
      return { volts: null, problem: volts.length ? `${name} is wired to two different supplies` : `${name} has no supply: wire it to 5V` };
    }
    if (volts[0] < minVolts || volts[0] > maxVolts) {
      return { volts: null, problem: `${name} is on ${volts[0]} V, and it needs ${minVolts} V to ${maxVolts} V: wire it to 5V` };
    }
  }
  if (!ground.length) {
    return { volts: null, problem: `no GND pin (${definition.ground.numbers}) is wired to GND` };
  }
  return { volts: at(definition.supplies.at(-1).pin)[0], problem: null };
}

/** What a motor's terminal is wired to: fixed voltages, H-bridge outputs, and what cannot turn a motor (GPIOs, a resistor). */
function motorTerminal(nets, member, diagram, catalog) {
  const { strong, weak } = netDrivers(nets, member, diagram, catalog);
  const outputs = strong.gpios.filter((name) => name.includes(":"));
  return {
    volts: voltsAt(nets, member, diagram, catalog),
    outputs,
    gpios: strong.gpios.filter((name) => !name.includes(":")),
    throughResistor: !outputs.length && !strong.power && !strong.ground && weak.power + weak.ground + weak.gpios.length > strong.gpios.length,
  };
}

/** A terminal's voltage now: { volts } (null: nothing drives it), or { volts: null, short: true }. */
function terminalVolts(terminal, outputs) {
  const volts = new Set(terminal.volts);
  for (const name of terminal.outputs) {
    if (outputs[name].level !== null) {
      volts.add(outputs[name].level === 1 ? outputs[name].volts : 0);
    }
  }
  return volts.size > 1 ? { volts: null, short: true } : { volts: volts.size ? [...volts][0] : null, short: false };
}

/** Why nothing drives a motor's terminal ("+" or "−"). */
function openTerminal(sign, terminal, outputs) {
  if (terminal.outputs.length) {
    const name = terminal.outputs[0];
    const { partId, pin } = splitEndpoint(name);
    return `${partId} ${pin} is off: ${outputs[name].reason}`;
  }
  if (terminal.gpios.length) {
    return `${sign} is wired to ${terminal.gpios[0]}: a GPIO pin gives a few milliamperes, too little for a motor. Use a driver`;
  }
  return terminal.throughResistor ? `${sign} is behind a resistor: too little current for a motor` : `${sign} is not connected`;
}

/**
 * The circuit's H-bridges and DC motors, worked out once per circuit so that
 * they can be read on every pin change (D-051). An H-bridge follows its data
 * sheet's truth table: with power, an output is at its input's level while its
 * enable is HIGH, and off (high impedance) while it is LOW. An input or enable
 * that nothing drives leaves its outputs off too: the data sheet gives no level
 * for an open input. A motor is driven by the voltage from + to −, as a share of
 * MOTOR_RATED_VOLTS: positive is forward. 0 is a fast stop (both terminals at one
 * voltage), and null a free-running one (a terminal is open).
 *
 * @returns {{ motors: string[], pins: string[], gpios: string[], read(pinStates): {
 *   outputs: Record<string, { level: 1|0|null, drive: string, volts: number, reason: string }>,
 *   bridges: Record<string, { problem: string|null, volts: number|null, levels: Record<string, 1|0|null> }>,
 *   motors: Record<string, { drive: number|null, reason: string, short: boolean }>,
 * } }} `pins` are the bridges' inputs, enables and outputs ("drv1:1A"), `gpios` the GPIO pins on their inputs and enables.
 */
export function compileDrives(diagram, catalog, inputs = { pressed: new Set() }, nets = null) {
  const ofKind = (kind) => diagram.parts.filter((part) => catalog[part.type].kind === kind);
  const bridgeParts = ofKind("h-bridge");
  const motorParts = ofKind("dc-motor");
  if (!bridgeParts.length && !motorParts.length) {
    return { motors: [], pins: [], gpios: [], read: () => ({ outputs: {}, bridges: {}, motors: {} }) };
  }
  nets ??= buildNets(diagram, catalog, inputs);
  const bridges = bridgeParts.map((part) => {
    const definition = catalog[part.type];
    const controls = [...new Set(definition.halves.flatMap((half) => [half.enable, half.input]))];
    return {
      id: part.id,
      ...bridgePower(nets, part, definition, diagram, catalog),
      halves: definition.halves,
      controls: controls.map((pin) => ({ pin, number: definition.pins.find((p) => p.name === pin).number, net: netDrivers(nets, node(part.id, pin), diagram, catalog) })),
    };
  });
  const motors = motorParts.map((part) => ({
    id: part.id,
    plus: motorTerminal(nets, node(part.id, "POS"), diagram, catalog),
    minus: motorTerminal(nets, node(part.id, "NEG"), diagram, catalog),
  }));
  return {
    motors: motors.map(({ id }) => id),
    gpios: [...new Set(bridges.flatMap(({ controls }) => controls.flatMap(({ net }) => [...net.strong.gpios, ...net.weak.gpios])))].filter((pin) => !pin.includes(":")),
    pins: bridges.flatMap(({ id, halves, controls }) => [...controls.map(({ pin }) => node(id, pin)), ...halves.map(({ output }) => node(id, output))]),
    read(pinStates) {
      const result = { outputs: {}, bridges: {}, motors: {} };
      for (const { id, problem, volts, halves, controls } of bridges) {
        const levels = Object.fromEntries(controls.map(({ pin, net }) => [pin, driversLevel(net, pinStates)]));
        const named = (pin) => `${pin} (pin ${controls.find((control) => control.pin === pin).number})`;
        for (const { input, enable, output } of halves) {
          const on = !problem && levels[enable] === 1 && levels[input] !== null;
          const reason = problem ?? (levels[enable] === null ? `${named(enable)} is not driven HIGH or LOW`
            : levels[enable] === 0 ? `${named(enable)} is LOW`
            : levels[input] === null ? `${named(input)} is not driven HIGH or LOW` : `${named(input)} is ${levels[input] ? "HIGH" : "LOW"}`);
          levels[output] = on ? levels[input] : null;
          result.outputs[node(id, output)] = { level: levels[output], drive: on ? "output" : "none", volts, reason };
        }
        result.bridges[id] = { problem, volts, levels };
      }
      for (const { id, plus, minus } of motors) {
        const [high, low] = [terminalVolts(plus, result.outputs), terminalVolts(minus, result.outputs)];
        const short = high.short || low.short;
        let drive = null;
        let reason;
        if (short) {
          reason = `${high.short ? "+" : "−"} is tied to two different voltages (short circuit)`;
        } else if (high.volts === null || low.volts === null) {
          reason = high.volts === null ? openTerminal("+", plus, result.outputs) : openTerminal("−", minus, result.outputs);
        } else {
          drive = Math.max(-1, Math.min(1, (high.volts - low.volts) / MOTOR_RATED_VOLTS));
          reason = `+ is at ${high.volts} V, − is at ${low.volts} V`;
        }
        result.motors[id] = { drive, reason, short };
      }
      return result;
    },
  };
}

/** Why a buzzer's pin is neither HIGH nor LOW: { pin, why: "open" | "short" | "input" (a GPIO) | "off" (a driver's output), at }. */
function buzzerFault(pin, { strong, weak }, pinStates) {
  const names = [...new Set([...strong.gpios, ...weak.gpios])];
  if (!names.length) {
    return { pin, why: "open", at: null };
  }
  if (names.some((name) => pinStates[name]?.drive === "output")) {
    return { pin, why: "short", at: null };
  }
  return { pin, why: names[0].includes(":") ? "off" : "input", at: names[0].replace(":", " ") };
}

/**
 * The circuit's buzzers, worked out once per circuit so that they can be read on every
 * pin change (D-054). `drive` is the voltage from + to −, as levels: 1 (+ HIGH, − LOW),
 * -1 (the other way round), 0 (both the same) or null (a pin of it is not driven: `fault`
 * says which and why). `signal` is the level at +.
 *
 * @returns {{ buzzers: string[], gpios: Record<string, string[]>, read(pinStates): Record<string, { drive: 1|0|-1|null, signal: 1|0|null, fault: object|null }> }}
 *   `gpios` are the GPIOs that reach each buzzer.
 */
export function compileBuzzers(diagram, catalog, inputs = { pressed: new Set() }, nets = null) {
  const parts = diagram.parts.filter((part) => catalog[part.type].kind === "buzzer");
  if (!parts.length) {
    return { buzzers: [], gpios: {}, read: () => ({}) };
  }
  nets ??= buildNets(diagram, catalog, inputs);
  const drives = compileDrives(diagram, catalog, inputs, nets); // a buzzer may sit on an H-bridge's output
  const buzzers = parts.map(({ id }) => {
    const [signal, ground] = ["+", "-"].map((pin) => netDrivers(nets, node(id, pin), diagram, catalog));
    const gpios = new Set([signal, ground].flatMap(({ strong, weak }) => [...strong.gpios, ...weak.gpios]).filter((name) => !name.includes(":")));
    return { id, signal, ground, gpios: [...gpios].sort() };
  });
  return {
    buzzers: buzzers.map(({ id }) => id),
    gpios: Object.fromEntries(buzzers.map(({ id, gpios }) => [id, gpios])),
    read(states) {
      const pinStates = drives.pins.length ? { ...states, ...drives.read(states).outputs } : states;
      return Object.fromEntries(buzzers.map(({ id, signal, ground }) => {
        const [high, low] = [driversLevel(signal, pinStates), driversLevel(ground, pinStates)];
        const fault = high === null ? buzzerFault("+", signal, pinStates) : low === null ? buzzerFault("−", ground, pinStates) : null;
        return [id, { drive: fault ? null : high - low, signal: high, fault }];
      }));
    },
  };
}

/**
 * What is wrong at a servo's supply pins, or null: { pin, why, at }. Its motor needs the supply itself, so neither a
 * GPIO pin nor a supply behind a resistor will do.
 */
function servoSupply(nets, part, { minVolts, maxVolts }, diagram, catalog) {
  const [vcc, gnd] = ["VCC", "GND"].map((pin) => {
    const { strong, weak } = netDrivers(nets, node(part.id, pin), diagram, catalog);
    return { volts: voltsAt(nets, node(part.id, pin), diagram, catalog), drivers: strong.gpios, behind: weak.power + weak.ground + weak.gpios.length > 0 };
  });
  const named = (volts) => (volts === 0 ? "GND" : volts === 5 ? "5V" : `${volts} V`);
  const without = (pin, { drivers, behind }) => (drivers.length ? { pin, why: "driver", at: drivers[0].replace(":", " ") } : { pin, why: behind ? "resistor" : "open", at: null });
  if (vcc.volts.length === 1 && gnd.volts.length === 1 && vcc.volts[0] === 0 && gnd.volts[0] > 0) {
    return { pin: "VCC", why: "swapped", at: null };
  }
  for (const [pin, { volts }] of [["VCC", vcc], ["GND", gnd]]) {
    if (volts.length > 1) {
      return { pin, why: "short", at: null };
    }
  }
  if (!vcc.volts.length) {
    return without("VCC", vcc);
  }
  if (vcc.volts[0] < minVolts || vcc.volts[0] > maxVolts) {
    return { pin: "VCC", why: "supply", at: named(vcc.volts[0]) };
  }
  return !gnd.volts.length ? without("GND", gnd) : gnd.volts[0] > 0 ? { pin: "GND", why: "supply", at: named(gnd.volts[0]) } : null;
}

/** The period of the timer that sends pulses on a pin, in ns, or null: the program switches the pin itself, or the timer holds it HIGH or LOW. */
const timerPeriod = (pin) => (pin?.pwm && pin.pwm.duty > 0 && pin.pwm.duty < 1 ? pin.pwm.periodNs : null);

/**
 * The circuit's servos, worked out once per circuit so that they can be read on every pin change (D-056): the level on the
 * PWM wire, `timerNs`, how often a timer sends a pulse on it (or null), and `problem`, what keeps the servo from turning at
 * a wire (servo.js puts it into words) or null.
 *
 * @returns {{ servos: string[], gpios: Record<string, string[]>, read(pinStates): Record<string, { level: 1|0|null, timerNs: number|null, problem: { pin: string, why: string, at: string|null }|null }> }}
 *   `gpios` are the GPIO pins that reach each servo's PWM wire.
 */
export function compileServos(diagram, catalog, inputs = { pressed: new Set() }, nets = null) {
  const parts = diagram.parts.filter((part) => catalog[part.type].kind === "servo");
  if (!parts.length) {
    return { servos: [], gpios: {}, read: () => ({}) };
  }
  nets ??= buildNets(diagram, catalog, inputs);
  const drives = compileDrives(diagram, catalog, inputs, nets); // the signal may come from an H-bridge's output
  const servos = parts.map((part) => {
    const signal = netDrivers(nets, node(part.id, "PWM"), diagram, catalog);
    const drivers = [...new Set([...signal.strong.gpios, ...signal.weak.gpios])];
    const [supply] = voltsAt(nets, node(part.id, "PWM"), diagram, catalog);
    const problem = servoSupply(nets, part, catalog[part.type].supply, diagram, catalog)
      ?? (!drivers.length && supply !== undefined ? { pin: "PWM", why: "supply", at: supply === 0 ? "GND" : supply === 5 ? "5V" : `${supply}V` } : null)
      ?? (!drivers.length && !signal.weak.power && !signal.weak.ground ? { pin: "PWM", why: "open", at: null } : null);
    return { id: part.id, signal, drivers, problem };
  });
  return {
    servos: servos.map(({ id }) => id),
    gpios: Object.fromEntries(servos.map(({ id, drivers }) => [id, drivers.filter((name) => !name.includes(":")).sort()])),
    read(states) {
      const pinStates = drives.pins.length ? { ...states, ...drives.read(states).outputs } : states;
      return Object.fromEntries(servos.map(({ id, signal, drivers, problem }) => {
        const level = driversLevel(signal, pinStates);
        const undriven = () => {
          if (drivers.some((name) => pinStates[name]?.drive === "output")) {
            return { pin: "PWM", why: "short", at: null };
          }
          return { pin: "PWM", why: drivers[0]?.includes(":") ? "off" : "input", at: drivers[0]?.replace(":", " ") ?? null };
        };
        return [id, { level, timerNs: drivers.length === 1 ? timerPeriod(pinStates[drivers[0]]) : null, problem: problem ?? (level === null ? undriven() : null) }];
      }));
    },
  };
}

/** The GPIOs on a net, and those behind resistors only: a net with a GPIO or a supply on it ends the way. */
function gpiosReached(nets, member, diagram, catalog) {
  const start = nets.strong.find(member);
  const seen = new Set([start]);
  const ways = [member];
  const found = { direct: [], behind: [] };
  while (ways.length) {
    const here = ways.pop();
    const { gpios, power, ground } = netDrivers(nets, here, diagram, catalog).strong;
    const names = gpios.filter((name) => !name.includes(":"));
    const first = nets.strong.find(here) === start;
    found[first ? "direct" : "behind"].push(...names);
    if (!first && (names.length || power || ground)) {
      continue;
    }
    for (const [a, b] of nets.resistors) {
      const [from, to] = [nets.strong.find(a), nets.strong.find(b)];
      const next = from === nets.strong.find(here) ? b : to === nets.strong.find(here) ? a : null;
      if (next !== null && !seen.has(nets.strong.find(next))) {
        seen.add(nets.strong.find(next));
        ways.push(next);
      }
    }
  }
  return found;
}

/**
 * The circuit's distance sensors (D-063), as the engine takes them, and what is wrong at a wire:
 * [{ id, trig, echo, powered, problem }], `trig` and `echo` the GPIOs that each pin reaches, through a series resistor
 * or a divider too, and `problem` as compileServos() has it, or null.
 */
export function compileDistanceSensors(diagram, catalog, inputs = { pressed: new Set() }) {
  const parts = diagram.parts.filter((part) => catalog[part.type].kind === "distance-sensor");
  if (!parts.length) {
    return [];
  }
  const nets = buildNets(diagram, catalog, inputs);
  return parts.map((part) => {
    const supply = servoSupply(nets, part, catalog[part.type].supply, diagram, catalog);
    const reached = {};
    let signal = null;
    for (const pin of ["TRIG", "ECHO"]) {
      const { direct, behind } = gpiosReached(nets, node(part.id, pin), diagram, catalog);
      const [tied] = voltsAt(nets, node(part.id, pin), diagram, catalog);
      reached[pin] = tied === undefined ? [...new Set([...direct, ...behind])].sort() : [];
      signal ??= tied !== undefined ? { pin, why: "supply", at: tied === 0 ? "GND" : tied === 5 ? "5V" : `${tied}V` } : reached[pin].length ? null : { pin, why: "open", at: null };
    }
    return { id: part.id, trig: reached.TRIG, echo: reached.ECHO, powered: supply === null, problem: supply ?? signal };
  });
}

/**
 * The lights of the parts marked `multiplexed` (a four-digit display, an LED matrix), or of
 * those that `followed` picks, worked out once per circuit so that they can be read on every
 * pin change: { parts: [{ id, names }], pins, lit(pinStates) } where lit() gives, for each part,
 * bit masks of its lights lit by evaluateCircuit()'s rule, 32 lights a mask (isLit() reads
 * light i: names[i]), or with { bare: true } only of those lit without a series resistor;
 * pins[id][i] are the GPIO pins that light i of a part hangs on.
 */
export function compileLights(diagram, catalog, inputs = { pressed: new Set() }, followed = (definition) => definition.multiplexed) {
  if (!diagram.parts.some((part) => followed(catalog[part.type]))) {
    return { parts: [], pins: {}, lit: () => ({}) };
  }
  const nets = buildNets(diagram, catalog, inputs);
  const drives = compileDrives(diagram, catalog, inputs, nets); // a light may sit on an H-bridge's output
  const netIds = new Map(); // a net's root -> index into drivers
  const drivers = [];
  const netOf = (member) => {
    const root = nets.weak.find(member) + "|" + nets.strong.find(member);
    if (!netIds.has(root)) {
      netIds.set(root, drivers.length);
      drivers.push(netDrivers(nets, member, diagram, catalog));
    }
    return netIds.get(root);
  };
  const parts = diagram.parts.filter((part) => followed(catalog[part.type])).map((part) => {
    const lights = catalog[part.type].lights?.(part) ?? [{ name: "LED", anode: "A", cathode: "C" }]; // a single LED
    return { id: part.id, names: lights.map((light) => light.name), anodes: lights.map((light) => netOf(node(part.id, light.anode))), cathodes: lights.map((light) => netOf(node(part.id, light.cathode))) };
  });
  // The GPIO pins on a light's two nets. On an H-bridge's output, those of the bridge's own pins.
  const pinsOn = (net) => [drivers[net].strong, drivers[net].weak].flatMap(({ gpios }) => gpios.flatMap((pin) => (pin.includes(":") ? drives.gpios : [pin])));
  return {
    parts: parts.map(({ id, names }) => ({ id, names })),
    pins: Object.fromEntries(parts.map(({ id, names, anodes, cathodes }) => [id, names.map((_, i) => [...new Set([...pinsOn(anodes[i]), ...pinsOn(cathodes[i])])])])),
    lit(states, { bare = false } = {}) {
      const pinStates = drives.pins.length ? { ...states, ...drives.read(states).outputs } : states;
      const levels = drivers.map(({ strong, weak }) => driversLevel(bare ? { strong, weak: { power: 0, ground: 0, gpios: [] } } : { strong, weak }, pinStates));
      const masks = {};
      for (const { id, anodes, cathodes } of parts) {
        const words = new Array(Math.ceil(anodes.length / 32)).fill(0);
        for (let i = 0; i < anodes.length; i++) {
          if (levels[anodes[i]] === 1 && levels[cathodes[i]] === 0) {
            words[i >> 5] |= 1 << (i & 31);
          }
        }
        masks[id] = words;
      }
      return masks;
    },
  };
}

/** The level that the simulator gives the GPIOs of a net (1 or 0), null for a conflict, undefined when it gives none. */
function resolvedLevel(gpios, pinStates) {
  let level;
  for (const gpio of gpios) {
    const state = pinStates[gpio];
    if (state?.state === "conflict") {
      return null;
    }
    if (state?.level === 1 || state?.level === 0) {
      if (level !== undefined && level !== state.level) {
        return null;
      }
      level = state.level;
    }
  }
  return level;
}

/**
 * The wired channels of the logic analyzers, worked out once per circuit so that they can be read on every
 * pin change (D-060): { list: [{ id: "la1:D0", part, name, pins }], levels(pinStates) }, `pins` the GPIOs on the
 * channel's net, and levels() in the order of the list: 1, 0, or null for none. A GPIO's own level comes first, since
 * it changes at the simulator's time; then what else drives the net: a supply, an H-bridge, or a pin behind a resistor.
 */
export function compileChannels(diagram, catalog, inputs = { pressed: new Set() }) {
  const analyzers = diagram.parts.filter((part) => catalog[part.type].kind === "logic-analyzer");
  if (!analyzers.length) {
    return { list: [], levels: () => [] };
  }
  const nets = buildNets(diagram, catalog, inputs);
  const drives = compileDrives(diagram, catalog, inputs, nets);
  const wired = new Set([...diagram.connections, ...pluggedPins(diagram, catalog)].flatMap(([from, to]) => [from, to]));
  const list = analyzers.flatMap((part) => catalog[part.type].pins.filter(({ name }) => name !== "GND" && wired.has(node(part.id, name))).map(({ name }) => {
    const id = node(part.id, name);
    const drivers = netDrivers(nets, id, diagram, catalog);
    const pins = drivers.strong.gpios.length ? drivers.strong.gpios : drivers.weak.gpios;
    return { id, part: part.id, name, pins: pins.map((pin) => pin.replace(":", " ")), drivers };
  }));
  return {
    list: list.map(({ id, part, name, pins }) => ({ id, part, name, pins })),
    levels(states) {
      const pinStates = drives.pins.length ? { ...states, ...drives.read(states).outputs } : states;
      return list.map(({ drivers }) => {
        const own = resolvedLevel(drivers.strong.gpios, pinStates);
        return own !== undefined ? own : driversLevel(drivers, pinStates) ?? resolvedLevel(drivers.weak.gpios, pinStates) ?? null;
      });
    },
  };
}

/**
 * Evaluates the circuit for the current simulator pin states.
 *
 * @returns {{
 *   leds: Record<string, { on: boolean, reason: string, warning?: string }>,
 *   lights: Record<string, Record<string, { on: boolean, reason: string, warning?: string }>>, // a 7-segment display's segments, an RGB LED's colors
 *   bridges: Record<string, { problem: string|null, volts: number|null, levels: Record<string, 1|0|null> }>,   // H-bridges (compileDrives)
 *   motors: Record<string, { drive: number|null, reason: string, short: boolean }>,   // DC motors (compileDrives)
 *   buzzers: Record<string, { drive: 1|0|-1|null, signal: 1|0|null, fault: object|null }>,   // buzzers (compileBuzzers)
 *   boardInputs: Record<string, { level: boolean|null, strength: string }>,
 *   links: string[][],   // GPIOs joined through held keypad keys and ON DIP switches (linkedGpioGroups)
 *   errors: string[],
 * }}
 */
export function evaluateCircuit(diagram, catalog, pinStates, inputs = { pressed: new Set() }) {
  const nets = buildNets(diagram, catalog, inputs);
  const links = linkedGpioGroups(diagram, catalog, nets);
  const linked = new Set(links.flat());
  const drives = compileDrives(diagram, catalog, inputs, nets).read(pinStates);
  const buzzers = compileBuzzers(diagram, catalog, inputs, nets).read(pinStates);
  pinStates = { ...pinStates, ...drives.outputs };
  const result = { leds: {}, lights: {}, bridges: drives.bridges, motors: drives.motors, buzzers, boardInputs: {}, links, errors: [] };
  for (const [id, motor] of Object.entries(drives.motors)) {
    if (motor.short) {
      result.errors.push(`${id}: ${motor.reason}.`);
    }
  }
  const diode = (partId, anodePin, cathodePin) => diodeState(
    netLevel(nets, node(partId, anodePin), diagram, catalog, pinStates),
    netLevel(nets, node(partId, cathodePin), diagram, catalog, pinStates),
  );

  for (const part of diagram.parts) {
    const definition = catalog[part.type];
    if (definition.kind === "led") {
      result.leds[part.id] = diode(part.id, "A", "C");
    } else if (definition.lights) {
      // Several LEDs with a common pin (a 7-segment display, an RGB LED): each lights by the LED's rule.
      result.lights[part.id] = Object.fromEntries(definition.lights(part).map(({ name, anode, cathode }) => [name, diode(part.id, anode, cathode)]));
    }
  }

  // External drive onto each board GPIO pin (pushbuttons, pulls, direct ties).
  for (const part of diagram.parts) {
    const definition = catalog[part.type];
    if (definition.kind !== "board") {
      continue;
    }
    for (const pin of definition.pins) {
      const role = definition.role(pin.name);
      if (role?.kind !== "gpio") {
        continue;
      }
      const member = node(part.id, pin.name);
      // Only external connections count: ignore the pin's own output. The GPIO model
      // resolves the outputs of linked GPIOs itself (links), so they don't count here.
      let level = netLevel(nets, member, diagram, catalog, pinStates, member, linked.has(role.gpio));
      if (level.contention) {
        level = pulledLevel(nets, member, diagram, catalog, pinStates, member, linked.has(role.gpio));
      }
      if (level.short) {
        result.errors.push(`Short circuit on the net of ${pin.name} (${role.gpio}): HIGH and LOW are tied together.`);
      }
      const externallyDriven = level.level !== null && (level.sources.high.length + level.sources.low.length) > 0;
      const previous = result.boardInputs[role.gpio];
      // A GPIO may appear on several header pins (and R9/R10 shorts); keep the strongest.
      if (!previous || (externallyDriven && previous.level === null) || (level.strength === "strong" && previous.strength !== "strong")) {
        result.boardInputs[role.gpio] = externallyDriven
          ? { level: level.level === 1, strength: level.strength }
          : { level: null, strength: "none" };
      }
    }
  }
  return result;
}
