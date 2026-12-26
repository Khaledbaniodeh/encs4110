/*
 * "Check wiring" for the parts of the labs: an LED (check-led.js), the LCD1602 of
 * Lab 8 and its I2C version, the potentiometer and the TMP36 of Lab 9, a
 * pushbutton, and the HC-SR04 distance sensor. Each check names one wire that is wrong or missing and one next
 * step, in the order a student can fix things in: the supply, the signal wires,
 * then what the running program does with the pins.
 *
 * It explains what the circuit evaluation (netlist.js, analog.js, lcd.js), the
 * live pin states and the run so far (run-evidence.js) already say; it decides
 * nothing itself and changes nothing. A pin's own wiring is followed through
 * wires, breadboard holes and closed buttons, not through resistors.
 *
 * Pure module — no DOM access.
 */
import { ANALOG_INPUTS, describePin } from "../board-state.js";
import { besideText, boardPin, checkLed, groupOf, holeName, looseEnd, nearestBoardPin, nearestSupply, reach, wireBeside } from "./check-led.js";
import { findPart, splitEndpoint } from "./diagram.js";
import { formatSpan } from "./distance-sensor.js";
import { bindI2cLcd, bindLcd, contrastOf, formatI2cAddress } from "./lcd.js";
import { pluggedPins } from "./netlist.js";

/** The pins of Lab 8's code, for a program that has not shown its own yet. */
const LAB_8 = Object.freeze({ RS: "PB0", RW: "PB1", E: "PB2", D4: "PB4", D5: "PB5", D6: "PB6", D7: "PB7" });
/** The LCD's lines that a program drives (RW may stay on GND). */
const LCD_LINES = Object.freeze(["RS", "E", "D4", "D5", "D6", "D7"]);
/** Lab 9's analog input. */
const LAB_9_PIN = "PE3";
/** Below this share of full contrast the text cannot be read. */
const READABLE = 0.25;

/** The parts' pins that belong on a supply: "+" or "GND". (A potentiometer's ends may be either way round.) */
const SUPPLY_PINS = Object.freeze({
  lcd1602: { VSS: "GND", VDD: "+", A: "+", K: "GND" },
  "lcd1602-i2c": { GND: "GND", VCC: "+" },
  tmp36: { VS: "+", GND: "GND" },
  "distance-sensor": { VCC: "+", GND: "GND" },
});

const gpioOfInput = (input) => Object.keys(ANALOG_INPUTS).find((gpio) => `AIN${ANALOG_INPUTS[gpio]}` === input);
const inputOfGpio = (gpio) => `AIN${ANALOG_INPUTS[gpio]}`;
const list = (names) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/**
 * What each pin of a part is wired to, and the answers a check gives about it.
 * Every answer has the shape checkLed() returns.
 */
function bench(diagram, catalog, id, { pressed, pinPosition }) {
  const kindOf = (at) => catalog[findPart(diagram, splitEndpoint(at).partId).type].kind;
  const at = (pin) => `${id}:${pin}`;
  const nets = new Map();

  /** { found, supplies: one entry a voltage, gpios, others } of a pin; each entry is { at, wires } and its name. */
  function net(pin) {
    if (!nets.has(pin)) {
      nets.set(pin, sort(pin, reach(at(pin), diagram, catalog, { pressed }, { direct: true })));
    }
    return nets.get(pin);
  }
  /** The same through resistors. */
  const netThrough = (pin) => sort(pin, reach(at(pin), diagram, catalog, { pressed }));
  function sort(pin, found) {
    const supplies = [];
    const gpios = [];
    for (const entry of found) {
      const { role } = entry;
      const volts = role?.kind === "ground" ? "GND" : role?.kind === "power" ? role.net : null;
      if (volts && !supplies.some((supply) => supply.net === volts)) {
        supplies.push({ ...entry, net: volts });
      } else if (role?.kind === "gpio" && !gpios.some(({ gpio }) => gpio === role.gpio)) {
        gpios.push({ ...entry, gpio: role.gpio });
      }
    }
    const others = found.filter((entry) => entry.at !== at(pin) && !["board", "breadboard"].includes(kindOf(entry.at)))
      .map((entry) => ({ ...entry, ...splitEndpoint(entry.at), kind: kindOf(entry.at) }));
    return { found, supplies, gpios, others };
  }

  /** "J2 pin 1 (GND)", "the top − rail of bb1", "SIG of pot1". */
  function place(end) {
    const { partId, pin } = splitEndpoint(end);
    if (kindOf(end) === "breadboard") {
      return holeName(end);
    }
    const role = catalog[findPart(diagram, partId).type].role?.(pin);
    return kindOf(end) === "board" ? `${boardPin(end)} (${role.gpio ?? role.net ?? "GND"})` : `${pin} of ${partId}`;
  }

  /**
   * The wire to move when a pin is on the wrong supply, as { wire, from }: the one nearest to the part, since the
   * others may feed more parts; but the one that feeds a breadboard rail, if that puts + on a − rail or GND on a + rail.
   */
  function culprit(pin, entry) {
    const feed = entry.wires.at(-1);
    const rail = feed === undefined ? null : /:[TB]([PN])\d+$/.exec(diagram.connections[feed].slice(0, 2).find((end) => end !== entry.at) ?? "");
    if (entry.wires.length <= 1 || (rail && (rail[1] === "N") !== (entry.net === "GND"))) {
      return { wire: feed, from: entry.at };
    }
    return farEnd(pin, entry.wires[0]);
  }
  /** The supply that a wire's end belongs on: "GND" or "+", or null. */
  function belongsOn(end) {
    const { partId, pin } = splitEndpoint(end);
    if (kindOf(end) === "board") {
      const role = catalog[findPart(diagram, partId).type].role(pin);
      return role?.kind === "ground" ? "GND" : role?.kind === "power" ? "+" : null;
    }
    if (kindOf(end) === "breadboard") {
      const rail = /^[TB]([PN])\d+$/.exec(pin);
      return rail ? (rail[1] === "P" ? "+" : "GND")
        : pluggedPins(diagram, catalog).filter(([, hole]) => groupOf(hole) === groupOf(end)).map(([other]) => belongsOn(other)).find(Boolean) ?? null;
    }
    return SUPPLY_PINS[kindOf(end)]?.[pin] ?? null;
  }
  /** The wire that joins two supplies on this pin's net: between a place for + and a place for GND, as { wire, from }. */
  function bridge(pin) {
    const here = new Set(net(pin).found.map((entry) => entry.at));
    const wire = diagram.connections.findIndex(([a, b]) => here.has(a) && here.has(b) && belongsOn(a) && belongsOn(b) && belongsOn(a) !== belongsOn(b));
    const [a, b] = diagram.connections[wire] ?? [];
    return wire < 0 ? null : { wire, from: net(pin).found.findIndex((entry) => entry.at === a) > net(pin).found.findIndex((entry) => entry.at === b) ? a : b };
  }
  /** A wire that is on a pin, with its other end: { wire, from }. */
  function farEnd(pin, wire) {
    const near = new Set(net(pin).found.filter(({ wires }) => !wires.length).map((node) => node.at));
    const [a, b] = diagram.connections[wire];
    return { wire, from: near.has(a) ? b : a };
  }

  const supplyNear = (volts, from) => {
    const to = nearestSupply(volts, from, diagram, catalog, pinPosition);
    return to && { ...to, label: volts };
  };
  /** A part's pin as the goal of a wire; on a breadboard, a free hole of its group. */
  const pinGoal = (end, name) => {
    const { partId, pin } = splitEndpoint(end);
    const { at: to } = looseEnd(reach(end, diagram, catalog, { pressed }, { direct: true }).filter(({ wires }) => !wires.length), end, "", diagram, catalog, () => null, pinPosition);
    return { at: to, name: to !== end && kindOf(to) === "breadboard" ? `${name} of ${partId} (${holeName(to)})` : `${name} of ${partId}`, label: pin };
  };
  const gpioNear = (gpio, from) => {
    const to = nearestBoardPin((role) => role?.gpio === gpio, from, diagram, catalog, pinPosition);
    return to && { at: to, name: `${gpio} (${boardPin(to)})`, label: gpio };
  };
  const problem = (title, detail, next, { pins = [], wires = [], guide = null, status = "wiring" } = {}) =>
    ({ status, title, detail, next, pins, wires: [...new Set(wires)].filter((wire) => wire !== undefined), guide });
  const mark = (end, label, tone = "problem") => ({ at: end, label, tone });
  const labelOf = (end) => {
    const { partId, pin } = splitEndpoint(end);
    const role = catalog[findPart(diagram, partId).type].role?.(pin);
    return role?.kind === "ground" ? "GND" : role?.gpio ?? role?.net ?? (kindOf(end) === "breadboard" ? "" : pin);
  };

  /** The first of these pins that reaches nothing, while its wire is one hole beside it: { pin: fits }, whether what a wire leads to belongs there. */
  function oneHoleOff(pins, idle = []) {
    for (const [pin, fits] of Object.entries(pins)) {
      const { found, supplies, gpios } = net(pin);
      const beside = supplies.length || gpios.length ? null : wireBeside(found, diagram, catalog, { pressed }, fits, pinPosition, idle.map(at));
      if (beside) {
        return problem(`The wire of ${kindOf(at(pin)) === "pushbutton" ? "leg " : ""}${pin} is one hole off`, besideText(beside), `Move that end of the marked wire to ${holeName(beside.to)}.`,
          { pins: [mark(beside.from, ""), mark(beside.to, splitEndpoint(beside.pin).pin, "path")], wires: [beside.wire] });
      }
    }
    return null;
  }

  /** A pin that reaches nothing: draw a wire from its free end to `goal(from)`, a { at, name, label }. */
  function missing(pin, goal, title, detail) {
    const { found } = net(pin);
    const { at: from, name, label = pin } = looseEnd(found, at(pin), `${kindOf(at(pin)) === "pushbutton" ? "leg " : ""}${pin} of ${id}`, diagram, catalog, (end) => goal(end)?.at, pinPosition);
    const to = goal(from);
    return problem(title, detail, `Drag a wire from ${name} to ${to?.name}.`, {
      pins: [mark(from, label), ...(to ? [mark(to.at, to.label)] : [])],
      wires: found.flatMap(({ wires }) => wires),
      guide: to ? [from, to.at] : null,
    });
  }

  /** A wire that goes to the wrong place: move the end of it that is not at the part. */
  function misplaced(pin, { wire, from }, goal, title, detail, after = "") {
    const to = goal(from);
    return problem(title, detail, `Move the marked wire from ${place(from)} to ${to?.name}${after}.`, {
      pins: [mark(at(pin), pin), mark(from, labelOf(from)), ...(to ? [mark(to.at, to.label, "path")] : [])],
      wires: [wire],
    });
  }

  /** The two wires of two pins, each on the other's place: { wire, from } of both. */
  function swapped(a, b, entries, title, detail, next) {
    return problem(title, detail, next, { pins: [mark(at(a), a), mark(at(b), b), ...entries.map(({ from }) => mark(from, labelOf(from)))], wires: entries.map(({ wire }) => wire) });
  }

  /** What is wrong with a pin that belongs on one of these supplies ("GND", "5V", "3.3V"; the first is suggested), or null. */
  function supplyFault(pin, wanted, why) {
    const { supplies, gpios } = net(pin);
    const goal = (from) => supplyNear(wanted[0], from);
    if (supplies.length > 1) {
      const wrong = supplies.find((entry) => !wanted.includes(entry.net)) ?? supplies[1];
      const { wire, from } = bridge(pin) ?? culprit(pin, wrong);
      const [a, b] = diagram.connections[wire];
      return problem(`${list(supplies.map((entry) => entry.net))} are joined`, "That is a short circuit: on the bench it can damage the board.",
        `Remove the marked wire between ${place(from === a ? b : a)} and ${place(from)}.`, { pins: [mark(a, labelOf(a)), mark(b, labelOf(b))], wires: [wire] });
    }
    if (supplies.length && !wanted.includes(supplies[0].net)) {
      return misplaced(pin, culprit(pin, supplies[0]), goal, `${pin} is on ${supplies[0].net}`, why);
    }
    if (supplies.length) {
      return null;
    }
    if (gpios.length) {
      return misplaced(pin, { wire: gpios[0].wires.at(-1), from: gpios[0].at }, goal, `${pin} is on ${gpios[0].gpio}`, `${why} A GPIO pin is not a supply.`);
    }
    const through = netThrough(pin).supplies.find((entry) => wanted.includes(entry.net));
    if (through) {
      return problem(`${pin} reaches ${through.net} only through a resistor`, "The simulator follows this pin only through wires.", `Wire ${pin} straight to ${through.net}.`,
        { pins: [mark(at(pin), pin), mark(through.at, through.net)], wires: through.wires });
    }
    return missing(pin, goal, net(pin).found.some(({ wires }) => wires.length) ? `${pin} does not reach ${pin === wanted[0] ? "a GND pin of the board" : wanted[0]}` : `${pin} is not connected`, why);
  }

  /** The two supply pins of a part the wrong way round, or null. */
  function reversed(plus, minus, consequence) {
    const [high] = net(plus).supplies;
    const [low] = net(minus).supplies;
    if (high?.net !== "GND" || !low || low.net === "GND") {
      return null;
    }
    return swapped(plus, minus, [culprit(plus, high), culprit(minus, low)], `${plus} and ${minus} are swapped`,
      `${plus} is on GND and ${minus} on ${low.net}. ${consequence}`, `Swap the two marked wires: ${plus} goes to ${low.net} and ${minus} to GND.`);
  }

  const path = (pins, tone) => ({
    pins: pins.flatMap((pin) => [mark(at(pin), pin, tone), ...[...net(pin).gpios.slice(0, 1), ...net(pin).supplies.slice(0, 1)].map((entry) => mark(entry.at, labelOf(entry.at), tone))]),
    wires: pins.flatMap((pin) => [...net(pin).gpios.slice(0, 1), ...net(pin).supplies.slice(0, 1)].flatMap(({ wires }) => wires)),
  });

  return { at, net, netThrough, place, culprit, farEnd, oneHoleOff, supplyNear, gpioNear, pinGoal, problem, mark, missing, misplaced, swapped, supplyFault, reversed, path };
}

/** What a wire leads to, for oneHoleOff(). */
const toGround = (found) => found.some(({ role }) => role?.kind === "ground");
const toPower = (found) => found.some(({ role }) => role?.kind === "power");
const toGpio = (found) => found.some(({ role }) => role?.kind === "gpio");

/** The clock, direction and digital enable of an output pin. */
const makeOutput = (gpio) => `In your code, enable the clock of port ${gpio[1]}, then set bit ${gpio[2]} in GPIO${gpio[1]}->DIR and GPIO${gpio[1]}->DEN.`;
const halted = (live) => (live.halted ? " The CPU is halted, so it stays like this until you resume." : "");

/* --- The LCD1602 of Lab 8 ---------------------------------------------------------- */

function checkLcd(diagram, catalog, id, context) {
  const b = bench(diagram, catalog, id, context);
  const { live, analog, pinStates, evidence, lcd } = context;
  const binding = bindLcd(diagram, catalog, id);
  const shown = programLines();
  /** The pin a line goes to: the one the running program uses, else Lab 8's. */
  const pinFor = (name) => shown?.[name] ?? LAB_8[name];
  const onKnob = (found) => found.some(({ at }) => at.endsWith(":SIG") && catalog[findPart(diagram, splitEndpoint(at).partId).type].kind === "potentiometer");
  /** A wire from this line's GPIO pin, not from one that another line uses. */
  const fitsLine = (name) => (found) => toGpio(found) && !found.some(({ role }) => [...LCD_LINES, "RW"].some((other) => other !== name && pinFor(other) === role?.gpio));
  const supply = b.reversed("VDD", "VSS", "On the bench this can destroy the LCD: unplug it at once.")
    ?? b.oneHoleOff({ VSS: toGround, VDD: toPower, V0: onKnob, ...Object.fromEntries(LCD_LINES.map((name) => [name, fitsLine(name)])), RW: (found) => toGround(found) || fitsLine("RW")(found), A: toPower, K: toGround }, ["D0", "D1", "D2", "D3"])
    ?? b.supplyFault("VSS", ["GND"], "VSS is the LCD's ground.")
    ?? b.supplyFault("VDD", ["5V", "3.3V"], "VDD feeds the LCD: without it nothing shows.");
  const wired = supply ?? contrastFault() ?? lineFault();
  if (wired) {
    return wired;
  }

  const all = [...LCD_LINES, "RW"];
  const own = (name) => b.net(name).gpios.map(({ gpio }) => gpio);
  if (!live.ok) {
    const other = LCD_LINES.filter((name) => !own(name).includes(LAB_8[name]));
    return backlightFault() ?? b.problem("The wiring is complete",
      `${other.length ? `Not as in Lab 8: ${list(other.map((name) => `${name} is on ${own(name)[0]} (Lab 8: ${LAB_8[name]})`))}. Your code has to use the same pins.` : "RS, E and D4–D7 are on the pins of Lab 8's code."} No live reading: ${live.reason}.`,
      live.next, { status: "waiting", ...b.path(all, "path") });
  }

  // The pins the program uses for the LCD, from the way it started it.
  const lines = shown;
  if (lines) {
    const wrong = LCD_LINES.filter((name) => lines[name] && !own(name).includes(lines[name]));
    if (wrong.length) {
      const [name] = wrong;
      const other = wrong.find((n) => own(n).includes(lines[name]) && own(name).includes(lines[n]));
      if (other) {
        const [first, second] = [b.net(name).gpios[0], b.net(other).gpios[0]];
        return b.problem(`${name} and ${other} are swapped`, `Your code uses ${lines[name]} for ${name} and ${lines[other]} for ${other}. The wires are the other way round.`,
          `Swap the two marked wires at ${b.place(first.at)} and ${b.place(second.at)}, then press Reset.`,
          { pins: [b.mark(b.at(name), name), b.mark(b.at(other), other), b.mark(first.at, first.gpio), b.mark(second.at, second.gpio)], wires: [first.wires.at(-1), second.wires.at(-1)] });
      }
      const [entry] = b.net(name).gpios;
      return b.misplaced(name, { wire: entry.wires.at(-1), from: entry.at }, (from) => b.gpioNear(lines[name], from), `${name} is on ${entry.gpio}`,
        `Your code uses ${lines[name]} for ${name}.${wrong.length > 1 ? ` ${wrong.length - 1} more ${wrong.length > 2 ? "wires are" : "wire is"} on another pin than in your code.` : ""}`, ", then press Reset");
    }
  }
  if (lcd?.rewired) {
    return b.problem("The wiring was changed during this run", "The LCD got its start-up commands before that, so what it shows now can be wrong.", "Press Reset: your code then starts the LCD again.", { status: "pin", ...b.path(all, "path") });
  }
  const [rw] = own("RW");
  if (lcd?.displayOn && rw && !b.net("RW").supplies.length && pinStates[rw]?.drive !== "output") {
    return b.problem(`RW is on ${rw}, and your code does not drive it`, `RW LOW means write. On the bench a line that nothing drives can read HIGH.${halted(live)}`, `Move RW to GND, or make ${rw} an output and keep it LOW.`, { status: "pin", ...b.path(["RW"], "problem") });
  }
  if (lcd?.displayOn) {
    return backlightFault() ?? b.problem(`${id} works`, `Your code started it, and its display is on.${halted(live)}`,
      b.net("VDD").supplies[0].net === "3.3V" ? "Nothing to fix here. On the bench, move VDD to 5V: at 3.3 V the text can be too faint to read." : "Nothing to fix.", { status: "ok", ...b.path(all, "ok") });
  }
  for (const name of all) {
    const gpio = own(name).find((pin) => pinStates[pin]) ?? own(name)[0];
    if (gpio && !b.net(name).supplies.length && pinStates[gpio]?.drive !== "output") {
      const { label, detail } = describePin({ pins: pinStates }, gpio);
      return b.problem(`The wiring is complete, but ${gpio} is not an output`, `${name} is on ${gpio}. Live reading: ${gpio} is ${label} (${detail}).${halted(live)}`, makeOutput(gpio), { status: "pin", ...b.path([name], "problem") });
    }
  }
  return b.problem("The wiring is complete, but the display is not on yet", `Your code has not finished the LCD's start-up commands.${halted(live)}`,
    `Check that your code calls its LCD start-up function, and that it pulses E on ${own("E")[0]}.`, { status: "pin", ...b.path(all, "path") });

  /** The pins in the program's start-up of the LCD, or null: not running, not clear yet, or more than one LCD. */
  function programLines() {
    return live.ok && diagram.parts.filter((part) => catalog[part.type].kind === "lcd1602").length === 1 ? evidence.lcdLines : null;
  }
  /** V0: open, on a knob's outer pin, or at a voltage that hides the text. */
  function contrastFault() {
    const contrast = contrastOf(binding, analog);
    const net = b.net("V0");
    const knob = net.others.find(({ kind }) => kind === "potentiometer");
    const why = "V0 sets the contrast: the text shows only near 0 V.";
    // A knob without a job yet is meant for V0; else GND, the strongest contrast.
    const goal = (from) => {
      const free = knob?.partId ?? diagram.parts.find((part) => catalog[part.type].kind === "potentiometer" && middleIsFree(part.id))?.id;
      return free ? b.pinGoal(`${free}:SIG`, "SIG, the middle pin") : b.supplyNear("GND", from);
    };
    if (knob && knob.pin !== "SIG" && knob.wires.length <= 1 && !net.others.some(({ partId, pin }) => partId === knob.partId && pin === "SIG") && (contrast?.level ?? 0) <= READABLE) {
      const wire = knob.wires[0];
      return b.misplaced("V0", wire === undefined ? { from: knob.at } : b.farEnd("V0", wire), goal, `V0 is on ${knob.pin} of ${knob.partId}, not on its middle pin`, why);
    }
    if (contrast?.pot && analog.pots[contrast.pot].volts === null) { // one of its ends is open
      return checkPotentiometer(diagram, catalog, contrast.pot, context);
    }
    if (contrast?.open) {
      return b.missing("V0", goal, net.found.some(({ wires }) => wires.length) ? "V0 (contrast) does not reach a voltage" : "V0 (contrast) is not connected", why);
    }
    if (!contrast) {
      const [gpio] = net.gpios;
      return gpio && !net.supplies.length ? b.misplaced("V0", { wire: gpio.wires.at(-1), from: gpio.at }, goal, `V0 is on ${gpio.gpio}`, `${why} A GPIO pin does not give it a steady voltage.`) : null;
    }
    if (contrast.level > READABLE) {
      return null;
    }
    const volts = `${contrast.volts.toFixed(1)} V`;
    if (contrast.pot) {
      const pot = analog.pots[contrast.pot];
      const share = Math.round((contrast.volts / contrast.supplyVolts) * 100);
      const position = Math.abs(share - pot.position) <= 1 ? 10 : 90; // which end of the knob is at 0 V
      return b.problem("The contrast hides the text", `V0 is at ${volts}. ${why}`, `Turn the knob of ${contrast.pot} to about ${position}%.`,
        { status: "pin", pins: [b.mark(b.at("V0"), "V0"), b.mark(`${contrast.pot}:SIG`, "SIG")], wires: net.others.find(({ partId }) => partId === contrast.pot)?.wires });
    }
    return net.supplies.length ? b.misplaced("V0", b.culprit("V0", net.supplies[0]), goal, `V0 is on ${net.supplies[0].net}`, why) : null;
  }
  function middleIsFree(pot) {
    const { gpios, supplies, others } = bench(diagram, catalog, pot, context).net("SIG");
    return !gpios.length && !supplies.length && !others.length;
  }

  /** RW, RS, E and D4–D7: each on a GPIO pin of its own (RW may be on GND). */
  function lineFault() {
    const says = (name) => (shown?.[name] ? `Your code uses ${shown[name]} for ${name}.` : `Lab 8's code uses ${LAB_8[name]} for ${name}.`);
    const gpiosOf = (name) => b.net(name).gpios;
    const goal = (name) => (from) => b.gpioNear(pinFor(name), from);
    const low = ["D0", "D1", "D2", "D3"].filter((name) => gpiosOf(name).length);
    if (low.length > 1 && LCD_LINES.slice(2).every((name) => !gpiosOf(name).length)) {
      return b.problem(`The data wires are on ${low[0]}–${low.at(-1)}`, "In 4-bit mode, as in Lab 8, the LCD reads only D4–D7.", "Move the marked wires from D0–D3 to D4–D7, in the same order.",
        { pins: [...low, "D4", "D5", "D6", "D7"].map((name) => b.mark(b.at(name), name, low.includes(name) ? "problem" : "path")), wires: low.flatMap((name) => gpiosOf(name)[0].wires.slice(0, 1)) });
    }
    for (const name of LCD_LINES) {
      const { gpios, supplies, found } = b.net(name);
      if (gpios.length && !supplies.length) {
        continue;
      }
      if (supplies.length) {
        return b.misplaced(name, b.culprit(name, supplies[0]), goal(name), `${name} is on ${supplies[0].net}`, `${says(name)} ${gpios.length ? `It is also on ${gpios[0].gpio}: a short circuit when that pin changes.` : "It has to change, so it needs a GPIO pin."}`);
      }
      const [behind] = b.netThrough(name).gpios;
      if (behind) {
        return b.problem(`${name} is behind a resistor`, "The simulator follows an LCD's signals only through wires.", `Wire ${name} straight to ${behind.gpio} (${boardPin(behind.at)}).`, { pins: [b.mark(b.at(name), name), b.mark(behind.at, behind.gpio)], wires: behind.wires });
      }
      const open = LCD_LINES.filter((n) => !gpiosOf(n).length && !b.net(n).supplies.length);
      return b.missing(name, goal(name), found.some(({ wires }) => wires.length) ? `${name} does not reach a GPIO pin` : `${name} is not connected`,
        `${says(name)}${open.length > 1 ? ` ${list(open.slice(1))} ${open.length > 2 ? "are" : "is"} still missing too.` : " Without it the LCD gets no command right."}`);
    }
    for (const name of LCD_LINES) {
      const [{ gpio }] = gpiosOf(name);
      const twin = LCD_LINES.find((other) => other > name && gpiosOf(other)[0].gpio === gpio) ?? LCD_LINES.find((other) => other !== name && gpiosOf(other)[0].gpio === gpio);
      if (twin) {
        const wrong = pinFor(name) === gpio ? twin : name;
        const entry = gpiosOf(wrong)[0];
        return b.misplaced(wrong, { wire: entry.wires.at(-1), from: entry.at }, goal(wrong), `${name} and ${twin} are on one pin, ${gpio}`, `Each line needs a pin of its own. ${says(wrong)}`);
      }
    }
    const rw = b.net("RW");
    const why = "RW LOW means write. The LCD takes commands and text only then.";
    if (rw.supplies.some((entry) => entry.net !== "GND")) {
      return b.supplyFault("RW", ["GND"], why);
    }
    if (!rw.supplies.length && !rw.gpios.length) {
      const asInLab = LCD_LINES.every((name) => gpiosOf(name)[0].gpio === LAB_8[name]);
      return b.missing("RW", (from) => (asInLab ? b.gpioNear(LAB_8.RW, from) : b.supplyNear("GND", from)), "RW is not connected", why);
    }
    return null;
  }

  function backlightFault() {
    return binding.backlight ? null : b.supplyFault("A", ["5V", "3.3V"], "A is the + side of the backlight. The text works without it, but the display stays dark.") ?? b.supplyFault("K", ["GND"], "K is the − side of the backlight. The text works without it, but the display stays dark.");
  }
}

/* --- The LCD1602 with an I2C backpack ---------------------------------------------- */

function checkI2cLcd(diagram, catalog, id, context) {
  const b = bench(diagram, catalog, id, context);
  const { live, evidence, lcd, i2c } = context;
  const { address, errors } = bindI2cLcd(diagram, catalog, id);
  const PINS = { SDA: "PB3", SCL: "PB2" };
  const supply = b.reversed("VCC", "GND", "On the bench this can destroy the module: unplug it at once.")
    ?? b.oneHoleOff({ GND: toGround, VCC: toPower, ...Object.fromEntries(Object.entries(PINS).map(([name, gpio]) => [name, (found) => found.some(({ role }) => role?.gpio === gpio)])) })
    ?? b.supplyFault("GND", ["GND"], "GND is the module's ground.")
    ?? b.supplyFault("VCC", ["5V", "3.3V"], "VCC feeds the module: without it nothing shows.");
  if (supply) {
    return supply;
  }
  const own = (name) => b.net(name).gpios;
  if (b.net("SDA").others.some(({ partId, pin }) => partId === id && pin === "SCL")) {
    return b.problem("SDA and SCL are joined", "Each line needs a pin of its own: SDA goes to PB3 and SCL to PB2.", "Remove the marked wire that joins them.",
      { pins: [b.mark(b.at("SDA"), "SDA"), b.mark(b.at("SCL"), "SCL")], wires: b.net("SDA").others.find(({ partId, pin }) => partId === id && pin === "SCL").wires });
  }
  const has = (name, gpio) => own(name).some((entry) => entry.gpio === gpio);
  if (has("SDA", PINS.SCL) && has("SCL", PINS.SDA)) {
    const entries = ["SDA", "SCL"].map((name) => own(name)[0]);
    return b.swapped("SDA", "SCL", entries.map(({ wires, at }) => ({ wire: wires.at(-1), from: at })), "SDA and SCL are swapped", "I2C0 has SDA on PB3 and SCL on PB2. The wires are the other way round.",
      `Swap the two marked wires at ${b.place(entries[0].at)} and ${b.place(entries[1].at)}.`);
  }
  for (const [name, gpio] of Object.entries(PINS)) {
    const { gpios, supplies, found } = b.net(name);
    const goal = (from) => b.gpioNear(gpio, from);
    const why = `I2C0 has ${name} on ${gpio}.`;
    if (supplies.length) {
      return b.misplaced(name, b.culprit(name, supplies[0]), goal, `${name} is on ${supplies[0].net}`, why);
    }
    if (!has(name, gpio)) {
      return gpios.length ? b.misplaced(name, { wire: gpios[0].wires.at(-1), from: gpios[0].at }, goal, `${name} is on ${gpios[0].gpio}`, why)
        : b.missing(name, goal, found.some(({ wires }) => wires.length) ? `${name} does not reach ${gpio}` : `${name} is not connected`, why);
    }
  }
  const all = ["GND", "VCC", "SDA", "SCL"];
  if (address === null) {
    return b.problem("The I²C address is not possible", errors[0], `Choose an address in the settings of ${id}.`, { status: "pin", ...b.path(["SDA", "SCL"], "path") });
  }
  if (!i2c) {
    return b.problem("The wiring is correct", "I2C0 is not modeled in this edition, so nothing can be written to the display.", "Use the browser edition for this part.", { status: "waiting", ...b.path(all, "path") });
  }
  if (!live.ok) {
    return b.problem("The wiring is correct", `${id} answers at address ${formatI2cAddress(address)}. No live reading: ${live.reason}.`, live.next, { status: "waiting", ...b.path(all, "path") });
  }
  const called = Number(evidence.i2cNoAnswer?.address ?? NaN);
  if (evidence.i2cNoAnswer && called !== address) {
    return b.problem("The wiring is correct, but the address is not", `Your code calls address ${formatI2cAddress(called)}, and ${id} answers at ${formatI2cAddress(address)}.`,
      `In your code, use ${formatI2cAddress(address)}, or choose the other address in the settings of ${id}.`, { status: "pin", ...b.path(["SDA", "SCL"], "path") });
  }
  if (evidence.i2cNoAnswer) {
    return b.problem("The wiring is correct now", "Your code called the display before it could answer.", "Press Reset: your code then starts the display again.", { status: "pin", ...b.path(all, "path") });
  }
  if (lcd?.displayOn) {
    return b.problem(`${id} works`, `Your code started it at address ${formatI2cAddress(address)}, and its display is on.${halted(live)}`,
      b.net("VCC").supplies[0].net === "3.3V" ? "Nothing to fix here. On the bench, move VCC to 5V: at 3.3 V the text can be too faint to read." : "Nothing to fix.", { status: "ok", ...b.path(all, "ok") });
  }
  return b.problem("The wiring is correct, but the display is not on yet", `${lcd?.bytes ? "Your code has not finished the display's start-up commands." : `No byte has reached ${id} yet.`}${halted(live)}`,
    "Check that your code sets up I2C0 and calls its LCD start-up function.", { status: "pin", ...b.path(all, "path") });
}

/* --- The potentiometer and the TMP36 of Lab 9 -------------------------------------- */

/** The analog input a new wire should go to: one the running program reads, else Lab 9's. */
function analogPin({ live, evidence }) {
  const read = live.ok ? [...evidence.adc.keys()].map(gpioOfInput).find(Boolean) : null;
  return { gpio: read ?? LAB_9_PIN, says: read ? `Your code reads ${inputOfGpio(read)}, on ${read}.` : `Lab 9 reads ${LAB_9_PIN} (${inputOfGpio(LAB_9_PIN)}).` };
}

/** What is wrong with the wire from an analog output (`pin`) to the ADC, or with the program's use of it; else that it works. */
function checkAnalogOutput(b, id, pin, all, context) {
  const { live, evidence, analog, pinStates } = context;
  const { gpios, found } = b.net(pin);
  const { gpio: wanted, says } = analogPin(context);
  const goal = (from) => b.gpioNear(wanted, from);
  const entry = gpios.find(({ gpio }) => ANALOG_INPUTS[gpio] !== undefined);
  if (!gpios.length) {
    return b.missing(pin, goal, found.some(({ wires }) => wires.length) ? `${pin} does not reach an analog input` : `${pin} is not connected`, says);
  }
  if (!entry) {
    return b.misplaced(pin, { wire: gpios[0].wires.at(-1), from: gpios[0].at }, goal, `${pin} is on ${gpios[0].gpio}, which has no analog input`, `${says} Analog inputs are PE0–PE5, PD0–PD3, PB4 and PB5.`);
  }
  const { gpio } = entry;
  const input = inputOfGpio(gpio);
  if (!live.ok) {
    return b.problem("The wiring is correct", `${pin} is on ${gpio}, which is ${input}. No live reading: ${live.reason}.`, live.next, { status: "waiting", ...b.path(all, "path") });
  }
  const reads = [...evidence.adc.keys()].filter(gpioOfInput);
  if (!evidence.adc.has(input) && reads.length) {
    return b.misplaced(pin, { wire: entry.wires.at(-1), from: entry.at }, goal, `Your code reads another pin than ${gpio}`, `${id} is on ${gpio} (${input}). ${says}`);
  }
  if (!evidence.adc.has(input)) {
    return b.problem(`The wiring is correct, but your code has not read ${gpio}`, `${id} is on ${gpio}, which is ${input}. The ADC has not converted it in this run.${halted(live)}`,
      `In your code, choose ${input} in ADC0->SSMUX3 (write ${ANALOG_INPUTS[gpio]}) and start sequencer 3.`, { status: "pin", ...b.path([pin], "path") });
  }
  const warning = evidence.adcWarnings.get(input);
  if (warning?.kind === "not-analog") {
    return b.problem(`The wiring is correct, but ${gpio} is not set up as an analog input`, `${warning.detail}${halted(live)}`,
      `In your code, set bit ${gpio[2]} in GPIO${gpio[1]}->AMSEL and clear it in GPIO${gpio[1]}->DEN.`, { status: "pin", ...b.path([pin], "problem") });
  }
  if (pinStates[gpio]?.drive === "output") {
    return b.problem(`${gpio} is an output in your code`, `It drives against ${id}.${halted(live)}`, `In your code, clear bit ${gpio[2]} in GPIO${gpio[1]}->DIR.`, { status: "pin", ...b.path([pin], "problem") });
  }
  const { code } = evidence.adc.get(input);
  const volts = analog.inputs[gpio];
  return b.problem(`${id} works`, `It gives ${volts === undefined ? "a voltage" : `${volts.toFixed(2)} V`} on ${gpio}, and your code read ${code} from ${input}.${halted(live)}`, "Nothing to fix.", { status: "ok", ...b.path(all, "ok") });
}

function checkPotentiometer(diagram, catalog, id, context) {
  const b = bench(diagram, catalog, id, context);
  const [vcc, sig, gnd] = ["VCC", "SIG", "GND"].map(b.net);
  const lcds = sig.others.filter(({ kind, pin }) => kind === "lcd1602" && pin === "V0").map(({ partId }) => partId);
  const isOut = ({ gpios, others }) => gpios.length > 0 || others.some(({ kind, pin }) => kind === "lcd1602" && pin === "V0");
  const ends = [["VCC", vcc], ["GND", gnd]];

  /** An LCD without a contrast voltage: the knob is meant for it. */
  const dark = sig.gpios.length ? null : diagram.parts.find((part) => catalog[part.type].kind === "lcd1602" && !bindLcd(diagram, catalog, part.id).contrastConnected)?.id;

  const beside = b.oneHoleOff({ SIG: (found) => (dark ? found.some(({ at }) => at === `${dark}:V0`) : !lcds.length && toGpio(found)), VCC: toPower, GND: toGround });
  if (beside) {
    return beside;
  }

  // The middle pin on a supply: the wire of an outer pin sits there, or a wire too many.
  if (sig.supplies.length) {
    const outer = ends.find(([, net]) => !net.supplies.length && isOut(net));
    const why = "SIG, the middle pin, gives the voltage between the two ends. It must not be tied to a supply.";
    if (outer && !isOut(sig)) {
      return b.swapped("SIG", outer[0], [b.culprit("SIG", sig.supplies[0]), b.farEnd(outer[0], (outer[1].gpios[0] ?? outer[1].others[0]).wires[0])], `SIG and ${outer[0]} are swapped`,
        `SIG is on ${sig.supplies[0].net}. ${why}`, `Swap the two marked wires at ${id}: SIG is the middle pin.`);
    }
    const goal = (from) => (dark ? b.pinGoal(`${dark}:V0`, "V0") : b.gpioNear(analogPin(context).gpio, from));
    const { wire, from } = b.culprit("SIG", sig.supplies[0]);
    return isOut(sig) ? b.problem(`SIG is on ${sig.supplies[0].net}`, why, `Remove the marked wire at ${b.place(from)}.`, { pins: [b.mark(b.at("SIG"), "SIG"), b.mark(from, sig.supplies[0].net)], wires: [wire] })
      : b.misplaced("SIG", { wire, from }, goal, `SIG is on ${sig.supplies[0].net}`, why);
  }
  // The ends may be either way round: one on GND, the other on the supply.
  const turned = gnd.supplies.length === 1 && gnd.supplies[0].net !== "GND" && (vcc.supplies.length ? vcc.supplies.every(({ net }) => net === "GND") : true);
  const [high, low] = turned ? ["GND", "VCC"] : ["VCC", "GND"];
  const supply = lcds.length || dark ? ["5V", "3.3V"] : ["3.3V", "5V"];
  const fault = b.supplyFault(low, ["GND"], `One end of ${id} goes to GND, the other to ${supply[0]}: the knob then turns SIG between them.`)
    ?? b.supplyFault(high, supply, `One end of ${id} goes to ${supply[0]}, the other to GND: the knob then turns SIG between them.`);
  if (fault) {
    return fault;
  }
  const over = b.net(high).supplies[0];
  if (over.net === "5V" && sig.gpios.length) {
    return b.misplaced(high, b.culprit(high, over), (from) => b.supplyNear("3.3V", from), `${high} is on 5V`, `The knob can then put 5 V on ${sig.gpios[0].gpio}. The pin reads 0 V to 3.3 V, and more can damage it.`);
  }
  if (lcds.length && !sig.gpios.length) {
    const volts = context.analog.pots[id]?.volts;
    return b.problem(`${id} works`, `It sets the contrast of ${lcds[0]}: V0 is at ${volts.toFixed(2)} V.`, "Nothing to fix.", { status: "ok", ...b.path(["VCC", "SIG", "GND"], "ok"), wires: [...b.path(["VCC", "GND"], "ok").wires, ...sig.others.flatMap(({ wires }) => wires)] });
  }
  if (dark) {
    return b.missing("SIG", () => b.pinGoal(`${dark}:V0`, "V0"), "SIG is not connected", `${dark} has no contrast voltage yet: SIG, the middle pin, sets it.`);
  }
  return checkAnalogOutput(b, id, "SIG", ["VCC", "SIG", "GND"], context);
}

function checkTmp36(diagram, catalog, id, context) {
  const b = bench(diagram, catalog, id, context);
  const [vs, out, gnd] = ["VS", "VOUT", "GND"].map(b.net);
  const hot = b.reversed("VS", "GND", "On the bench the sensor gets hot: unplug it at once.") ?? b.oneHoleOff({ GND: toGround, VS: toPower, VOUT: toGpio });
  if (hot) {
    return hot;
  }
  if (out.supplies.length) {
    const other = [["VS", vs], ["GND", gnd]].find(([, net]) => net.gpios.length && !net.supplies.length);
    const why = "VOUT, the middle leg, gives the voltage to measure.";
    if (other) {
      return b.swapped("VOUT", other[0], [b.culprit("VOUT", out.supplies[0]), b.farEnd(other[0], other[1].gpios[0].wires[0])], `VOUT and ${other[0]} are swapped`, `VOUT is on ${out.supplies[0].net}, and ${other[0]} on ${other[1].gpios[0].gpio}. ${why}`,
        `Swap the two marked wires at ${id}: VOUT is the middle leg.`);
    }
    return b.misplaced("VOUT", b.culprit("VOUT", out.supplies[0]), (from) => b.gpioNear(analogPin(context).gpio, from), `VOUT is on ${out.supplies[0].net}`, why);
  }
  return b.supplyFault("GND", ["GND"], "GND is the right leg, seen from the flat side.")
    ?? b.supplyFault("VS", ["3.3V", "5V"], "VS (+Vs) feeds the sensor: 2.7 V to 5.5 V. It is the left leg, seen from the flat side.")
    ?? checkAnalogOutput(b, id, "VOUT", ["VS", "VOUT", "GND"], context);
}

/* --- A pushbutton ------------------------------------------------------------------ */

function checkButton(diagram, catalog, id, context) {
  const { live, pinStates, pressed } = context;
  const held = pressed.has(id);
  const b = bench(diagram, catalog, id, { ...context, pressed: new Set([...pressed].filter((part) => part !== id)) }); // each leg by itself
  const legs = ["1", "2"].map((pin) => {
    const net = b.net(pin);
    return { pin, ...(net.supplies.length || net.gpios.length ? net : b.netThrough(pin)) }; // a resistor of its own on the way is fine
  });
  const joined = legs[0].others.find(({ partId, pin }) => partId === id && pin === "2");
  if (joined) {
    return b.problem(`Both legs of ${id} are joined`, `Pressing it then changes nothing. ${joined.wires.length ? "The marked wires join them." : "The breadboard joins the holes of one group."}`,
      joined.wires.length ? "Remove a marked wire, so that each leg has its own path." : `Move ${id} so that its legs sit in two different groups of holes.`,
      { pins: legs.map(({ pin }) => b.mark(b.at(pin), pin)), wires: joined.wires });
  }
  // A leg without a wire, while one sits beside it: from a GPIO pin, or from a supply if the other leg has its GPIO pin.
  const beside = b.oneHoleOff(Object.fromEntries(legs.map(({ pin }, index) => [pin, (found) => (legs[1 - index].gpios.length ? toGround(found) || toPower(found) : toGpio(found))])));
  if (beside) {
    return beside;
  }
  const short = legs.map(({ supplies }) => supplies[0]?.net);
  if (short[0] && short[1]) {
    const leg = short[0] === "GND" ? legs[1] : legs[0];
    return b.misplaced(leg.pin, b.culprit(leg.pin, leg.supplies[0]), inputGoal,
      short[0] === short[1] ? `Both legs of ${id} are on ${short[0]}` : `Pressing ${id} joins ${short[0]} and ${short[1]}`,
      `${short[0] === short[1] ? "Pressing it then changes nothing." : "That is a short circuit: on the bench it can damage the board."} One leg belongs on a GPIO pin that your code reads.`);
  }
  const leg = legs.find(({ gpios }) => gpios.length);
  if (!leg) {
    const free = legs.find(({ supplies }) => !supplies.length);
    return b.missing(free.pin, inputGoal, free.found.some(({ wires }) => wires.length) ? `Leg ${free.pin} does not reach a GPIO pin` : `Leg ${free.pin} is not connected`, `One leg of ${id} goes to a GPIO pin that your code reads, the other to GND.`);
  }
  const other = legs.find((candidate) => candidate !== leg);
  const [{ gpio }] = leg.gpios;
  const state = pinStates[gpio];
  if (!other.supplies.length && !other.gpios.length) {
    const down = live.ok && state?.drive === "pull-down";
    return b.missing(other.pin, (from) => b.supplyNear(down ? "3.3V" : "GND", from), other.found.some(({ wires }) => wires.length) ? `Leg ${other.pin} does not reach GND` : `Leg ${other.pin} is not connected`,
      `Pressing ${id} has to join ${gpio} to a level: ${down ? "3.3V, since your code turns on its pull-down" : "GND, with the pin's pull-up turned on in your code"}.`);
  }
  const scanned = other.gpios.length > 0; // a program may drive one pin and read the other, as with a keypad
  if (scanned && live.ok && ![gpio, other.gpios[0].gpio].some((pin) => pinStates[pin]?.drive === "output")) {
    return b.misplaced(other.pin, { wire: other.gpios[0].wires.at(-1), from: other.gpios[0].at }, (from) => b.supplyNear("GND", from), `Both legs of ${id} are on GPIO pins`, `Your code drives neither ${gpio} nor ${other.gpios[0].gpio}, so pressing it gives no level.`);
  }
  const target = scanned ? other.gpios[0].gpio : other.supplies[0].net;
  if (target === "5V") {
    return b.misplaced(other.pin, b.culprit(other.pin, other.supplies[0]), (from) => b.supplyNear("3.3V", from), `Leg ${other.pin} is on 5V`, `Pressing ${id} then puts 5 V on ${gpio}. The board works with 3.3 V, and more can damage a pin.`);
  }
  const toGround = target === "GND";
  const pull = toGround ? "PUR" : "PDR";
  const writePull = `GPIO${gpio[1]}->${pull} |= (1 << ${gpio[2]});`;
  if (!live.ok) {
    return b.problem("The wiring is correct", `Pressing ${id} joins ${gpio} to ${target}. No live reading: ${live.reason}.`, live.next, { status: "waiting", ...b.path(["1", "2"], "path") });
  }
  const { label, detail } = describePin({ pins: pinStates }, gpio);
  if (scanned) {
    return b.problem("The wiring is correct", `Pressing ${id} joins ${gpio} and ${target}, and your code drives one of them.${halted(live)}`, "Nothing to fix.", { status: "ok", ...b.path(["1", "2"], "ok") });
  }
  if (!state) {
    return b.problem("The wiring is correct", `No live reading of ${gpio}: the simulator has not reported this pin yet. Pressing ${id} joins it to ${target}.`, "Set the pin up as an input in your code; this check updates by itself.", { status: "waiting", ...b.path(["1", "2"], "path") });
  }
  if (state.drive === "output" || state.drive === "conflict") {
    return b.problem(`The wiring is correct, but ${gpio} is an output`, `Your code drives ${gpio}, so it cannot read ${id}.${halted(live)}`, `In your code, clear bit ${gpio[2]} in GPIO${gpio[1]}->DIR.`, { status: "pin", ...b.path([leg.pin], "problem") });
  }
  if (held) {
    return b.problem(`${id} works`, `It is pressed, and ${gpio} reads ${label}.${halted(live)}`, "Nothing to fix.", { status: "ok", ...b.path(["1", "2"], "ok") });
  }
  if (state.level === null) {
    return b.problem(`The wiring is correct, but ${gpio} floats`, `Live reading: ${gpio} is ${label} (${detail}). While ${id} is released, nothing gives it a level.${halted(live)}`, `In your code, turn on the pull-${toGround ? "up" : "down"}: ${writePull}`, { status: "pin", ...b.path([leg.pin], "problem") });
  }
  if (state.level === (toGround ? 0 : 1)) {
    return b.problem(`${gpio} is ${label} whether ${id} is pressed or not`, `Live reading: ${gpio} is ${label} (${detail}), and pressing ${id} joins it to ${target}.${halted(live)}`,
      `In your code, turn on the pull-${toGround ? "up" : "down"} instead: ${writePull}`, { status: "pin", ...b.path([leg.pin], "problem") });
  }
  return b.problem(`${id} works`, `Released, ${gpio} is ${label} (${detail}). Pressed, it goes ${toGround ? "LOW" : "HIGH"}.${halted(live)}`, "Nothing to fix.", { status: "ok", ...b.path(["1", "2"], "ok") });

  /** Where a new wire to an input goes: a pin that the running program reads with a pull resistor, else the course's PE0 as an example. */
  function inputGoal(from) {
    const input = live.ok ? Object.keys(pinStates).find((pin) => ["pull-up", "pull-down"].includes(pinStates[pin]?.drive) && !["PF0", "PF4"].includes(pin)) : null;
    const goal = b.gpioNear(input ?? "PE0", from);
    return goal && !input ? { ...goal, name: `the GPIO pin that your code reads, such as ${goal.name}` } : goal;
  }
}

/* --- The HC-SR04 distance sensor --------------------------------------------------- */

/** "All GPIO signals are 5-V tolerant when configured as inputs except for PD4, PD5, PB0 and PB1, which are limited to 3.6 V" (TM4C123GH6PM data sheet, page 649). */
const NOT_5V_TOLERANT = Object.freeze(["PB0", "PB1", "PD4", "PD5"]);
/** Pins to suggest: nothing on the board uses them, and they take 5 V. */
const TRIG_PINS = Object.freeze(["PA4", "PA5", "PA6", "PA7", "PE1", "PE2"]);
const ECHO_PINS = Object.freeze(["PC4", "PC5", "PC6", "PC7", "PE4", "PE5"]);

function checkDistanceSensor(diagram, catalog, id, context) {
  const b = bench(diagram, catalog, id, context);
  const { live, pinStates, distance } = context;
  const taken = new Set(diagram.connections.flatMap(([from, to]) => [from, to])
    .map((end) => { const { partId, pin } = splitEndpoint(end); const type = catalog[findPart(diagram, partId).type]; return type.kind === "board" ? type.role(pin)?.gpio : null; }));
  const free = (pins) => pins.find((gpio) => !taken.has(gpio)) ?? pins[0];
  const goal = (pin) => (from) => b.gpioNear(free(pin === "TRIG" ? TRIG_PINS : ECHO_PINS), from);
  const why = { TRIG: "TRIG starts each measurement: it needs a GPIO pin that your code drives.", ECHO: "ECHO gives the result: it needs a GPIO pin that your code reads." };
  const fault = b.reversed("VCC", "GND", "On the bench this can destroy the sensor: unplug it at once.")
    ?? b.oneHoleOff({ GND: toGround, VCC: toPower, TRIG: toGpio, ECHO: toGpio })
    ?? b.supplyFault("GND", ["GND"], "GND is the sensor's ground.")
    ?? b.supplyFault("VCC", ["5V"], "The sensor works with 5 V (4.5 V to 5.5 V).");
  if (fault) {
    return fault;
  }
  const pins = {};
  for (const pin of ["TRIG", "ECHO"]) {
    const { gpios, supplies, found } = b.net(pin);
    if (supplies.length) {
      return b.misplaced(pin, b.culprit(pin, supplies[0]), goal(pin), `${pin} is on ${supplies[0].net}`, why[pin]);
    }
    // A resistor on the way, or a divider, is fine.
    const entry = gpios[0] ?? b.netThrough(pin).gpios[0];
    if (!entry) {
      return b.missing(pin, goal(pin), found.some(({ wires }) => wires.length) ? `${pin} does not reach a GPIO pin` : `${pin} is not connected`, why[pin]);
    }
    pins[pin] = { ...entry, direct: gpios.length > 0 };
  }
  const [trig, echo] = [pins.TRIG.gpio, pins.ECHO.gpio];
  if (trig === echo) {
    return b.misplaced("ECHO", { wire: pins.ECHO.wires.at(-1), from: pins.ECHO.at }, goal("ECHO"), `TRIG and ECHO are on one pin, ${echo}`, "Your code drives one and reads the other, so each needs a pin of its own.");
  }
  if (pins.ECHO.direct && NOT_5V_TOLERANT.includes(echo)) {
    return b.misplaced("ECHO", { wire: pins.ECHO.wires.at(-1), from: pins.ECHO.at }, goal("ECHO"), `ECHO is on ${echo}`,
      `ECHO gives 5 V, but ${echo} takes only 3.6 V (as do ${list(NOT_5V_TOLERANT.filter((gpio) => gpio !== echo))}), so on the bench this can damage the board.`, ", and use that pin in your code");
  }
  const all = ["VCC", "GND", "TRIG", "ECHO"];
  const wires = [...pins.TRIG.wires, ...pins.ECHO.wires];
  const shown = (tone) => { const path = b.path(all, tone); return { ...path, wires: [...path.wires, ...wires] }; };
  if (!distance) {
    return b.problem("The wiring is complete", "This edition has no distance sensor, so nothing is measured.", "Use the browser edition for this part.", { status: "waiting", ...shown("path") });
  }
  if (!live.ok) {
    return b.problem("The wiring is complete", `TRIG is on ${trig} and ECHO on ${echo}: your code has to use the same pins. No live reading: ${live.reason}.`, live.next, { status: "waiting", ...shown("path") });
  }
  const isOutput = (gpio) => ["output", "conflict"].includes(pinStates[gpio]?.drive);
  if (isOutput(echo) && !isOutput(trig)) {
    return b.swapped("TRIG", "ECHO", [pins.TRIG, pins.ECHO].map(({ wires: own, at }) => ({ wire: own.at(-1), from: at })), "TRIG and ECHO are swapped",
      `Your code drives ${echo}, which is on ECHO, and not ${trig}, which is on TRIG.${halted(live)}`, `Swap the two marked wires at ${b.place(pins.TRIG.at)} and ${b.place(pins.ECHO.at)}.`);
  }
  if (!isOutput(trig)) {
    return b.problem(`The wiring is complete, but ${trig} is not an output`, `Your code has to drive ${trig} to start a measurement.${halted(live)}`, makeOutput(trig), { status: "pin", ...b.path(["TRIG"], "problem") });
  }
  if (isOutput(echo)) {
    return b.problem(`${echo} is an output in your code`, `It drives against ECHO of ${id}.${halted(live)}`, `In your code, clear bit ${echo[2]} in GPIO${echo[1]}->DIR.`, { status: "pin", ...b.path(["ECHO"], "problem") });
  }
  const { measured, short } = distance;
  if (short && !(Number(measured?.virtualTimeNs) > Number(short.virtualTimeNs))) {
    return b.problem("The wiring is complete, but the pulse on TRIG is too short", `It was HIGH for ${formatSpan(short.pulseNs)}, and the sensor needs at least 10 µs.${halted(live)}`,
      `In your code, keep ${trig} HIGH for at least 10 µs.`, { status: "pin", ...b.path(["TRIG"], "path") });
  }
  if (!measured) {
    return b.problem("The wiring is complete, but nothing has been measured yet", `No complete pulse has come on TRIG in this run.${halted(live)}`, `In your code, set ${trig} HIGH for at least 10 µs, then LOW.`, { status: "pin", ...shown("path") });
  }
  return b.problem(`${id} works`, `${measured.cm === null ? "Nothing was in range" : `It measured ${measured.cm} cm`}: ECHO was HIGH for ${formatSpan(measured.echoNs)} on ${echo}.${halted(live)}`, "Nothing to fix.", { status: "ok", ...shown("ok") });
}

const CHECKS = Object.freeze({ led: checkLed, lcd1602: checkLcd, "lcd1602-i2c": checkI2cLcd, potentiometer: checkPotentiometer, tmp36: checkTmp36, pushbutton: checkButton, "distance-sensor": checkDistanceSensor });

/** Whether "Check wiring" knows this kind of part. */
export const canCheckWiring = (kind) => Object.hasOwn(CHECKS, kind);

/**
 * @param id       the part
 * @param context  what checkLed() takes, and
 *   analog        the last evaluateAnalog() result
 *   evidence      the run so far (RunEvidence)
 *   lcd           the LCD's snapshot() with `rewired` (its wiring changed since the program started), or null
 *   i2c           whether this edition models I2C0
 *   distance      the sensor's last event of each result in this run: { measured, short, early } or {}; null in an edition without it
 * @returns the shape of checkLed(); `status` "ok" is a part that works
 */
export function checkWiring(diagram, catalog, id, context) {
  return CHECKS[catalog[findPart(diagram, id).type].kind](diagram, catalog, id, context);
}
