/*
 * Part catalog for the circuit workspace.
 *
 * Every part declares:
 *   size      local drawing size (world units; 9.6 = 0.1 in)
 *   pins      [{ name, x, y, label? }] in local coordinates, on the 0.1" grid
 *   status    "simulated"  — behavior derived from real simulator events
 *             "editor"     — can be placed and wired; no electrical behavior yet
 *   kind      used by the netlist (led, resistor, pushbutton, board, ...)
 *   category  the library group it is listed under (library parts)
 *   needs     what the simulator must model for the library to list it (a key of /api/health)
 *   render()  returns SVG markup for the part body (original artwork)
 *   update()  optional: patches a drawn body in place instead of drawing it again
 *
 * Electrical behavior lives in netlist.js; rendering here is pure strings so
 * the catalog can be imported (and validated) in Node.
 */
import { BOARD_PART } from "../board/launchpad.js";
import { SONAR, describeDistanceSensor, distanceOf } from "./distance-sensor.js";

const G = 9.6; // 0.1 inch

export const LED_COLORS = Object.freeze({
  red: { body: "#e53935", glow: "#ff5252" },
  green: { body: "#43a047", glow: "#69f0ae" },
  blue: { body: "#1e88e5", glow: "#82b1ff" },
  yellow: { body: "#fdd835", glow: "#ffff8d" },
  white: { body: "#eceff1", glow: "#ffffff" },
  orange: { body: "#fb8c00", glow: "#ffd180" },
});

export const RESISTOR_VALUES = Object.freeze(["220", "330", "470", "1k", "4.7k", "10k"]);

/** The resistor color code: a digit's color is the one at its index. */
const BAND_DIGITS = ["black", "brown", "red", "orange", "yellow", "green", "blue", "violet", "gray", "white"];
const BAND_HEX = Object.freeze({
  black: "#1b1b1b", brown: "#7a3e14", red: "#c62828", orange: "#f57c00", yellow: "#f7d21b", green: "#2e7d32",
  blue: "#1565c0", violet: "#7b2fa8", gray: "#7d838c", white: "#fafafa", gold: "#b8860b",
});

/** A stored resistor value ("220", "4.7k", "10k") in ohms, or null when it is not a resistance. */
export function parseOhms(value) {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([kM]?)\s*(?:Ω|ohms?)?\s*$/.exec(String(value ?? ""));
  const ohms = match ? Number(match[1]) * { "": 1, k: 1e3, M: 1e6 }[match[2]] : 0;
  return ohms > 0 ? ohms : null;
}

/** A stored resistor value with its unit: "220 Ω", "4.7 kΩ", "1 MΩ". */
export function formatOhms(value) {
  const ohms = parseOhms(value);
  if (ohms === null) {
    return String(value ?? "");
  }
  const [scale, unit] = ohms >= 1e6 ? [1e6, "MΩ"] : ohms >= 1e3 ? [1e3, "kΩ"] : [1, "Ω"];
  return `${Number((ohms / scale).toPrecision(6))} ${unit}`;
}

/**
 * The colors of a 4-band resistor with this value: two digits, multiplier, and
 * gold (5 %). Null for a value that two digits cannot show.
 */
export function resistorBands(value) {
  const ohms = parseOhms(value);
  if (ohms === null) {
    return null;
  }
  const multiplier = Math.floor(Math.log10(ohms) + 1e-9) - 1;
  const digits = Math.round(ohms / 10 ** multiplier);
  const exact = Math.abs(digits * 10 ** multiplier - ohms) < ohms * 1e-6;
  if (!exact || multiplier < -1 || multiplier > 9) {
    return null;
  }
  return [BAND_DIGITS[Math.floor(digits / 10)], BAND_DIGITS[digits % 10], multiplier === -1 ? "gold" : BAND_DIGITS[multiplier], "gold"];
}

function escapeXml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

/** The opacity of an LED's light and of the halo around it at a brightness from 0 to 1 (workspace.css has the halo's at 1). */
const lightOf = (glow) => Number((0.95 * glow).toFixed(3));
const haloOf = (glow) => Number((0.38 * glow).toFixed(3));

const led = {
  title: "LED (5 mm)",
  kind: "led",
  category: "Outputs",
  status: "simulated",
  idPrefix: "led",
  description: "Lights when its anode net is driven HIGH and its cathode net is LOW (logic-level model).",
  size: { width: 3 * G, height: 6 * G },
  defaultAttrs: { color: "red" },
  pins: [
    { name: "A", x: 1 * G, y: 6 * G, label: "Anode (+)" },
    { name: "C", x: 2 * G, y: 6 * G, label: "Cathode (−)" },
  ],
  /** `state.glow`: how bright it looks while it is on, 0 to 1, when a PWM signal lights it for a part of the time. */
  render(part, state = {}) {
    const color = LED_COLORS[part.attrs?.color] ?? LED_COLORS.red;
    const glow = state.on === true ? state.glow ?? 1 : 0;
    const lit = glow > 0;
    const dimmed = lit && glow < 1;
    const dome = `M${0.25 * G} ${3.3 * G} V${1.5 * G} A${1.25 * G} ${1.25 * G} 0 0 1 ${2.75 * G} ${1.5 * G} V${3.3 * G} Z`;
    return `
      <g class="part-led${lit ? " lit" : ""}">
        <line x1="${G}" y1="${3.4 * G}" x2="${G}" y2="${6 * G}" class="lead" />
        <polyline points="${2 * G},${3.4 * G} ${2 * G},${4.4 * G} ${2 * G},${6 * G}" class="lead" />
        ${lit ? `<circle cx="${1.5 * G}" cy="${1.6 * G}" r="${2.4 * G}" fill="${color.glow}" class="led-glow"${dimmed ? ` style="opacity: ${haloOf(glow)}"` : ""} />` : ""}
        <path d="${dome}"
              fill="${glow === 1 ? color.glow : color.body}" fill-opacity="${glow === 1 ? 0.95 : 0.78}" stroke="rgba(0,0,0,0.35)" stroke-width="0.6" />${dimmed ? `<path d="${dome}" fill="${color.glow}" fill-opacity="${lightOf(glow)}" class="led-dimmed" />` : ""}
        <rect x="${0.05 * G}" y="${3.15 * G}" width="${2.9 * G}" height="${0.35 * G}" rx="1" fill="${color.body}" opacity="0.9" />
        <path d="M${0.8 * G} ${1.0 * G} q ${0.3 * G} ${-0.5 * G} ${0.9 * G} ${-0.55 * G}" stroke="#fff" stroke-opacity="0.55" stroke-width="1.2" fill="none" />
      </g>`;
  },
};

const resistor = {
  title: "Resistor",
  kind: "resistor",
  category: "Passive",
  status: "simulated",
  idPrefix: "r",
  description: "Passes a logic level as a weak connection (a pull resistor loses to a direct connection).",
  size: { width: 6 * G, height: 2 * G },
  defaultAttrs: { value: "220" },
  pins: [
    { name: "1", x: 0, y: G },
    { name: "2", x: 6 * G, y: G },
  ],
  links: () => [{ a: "1", b: "2", strength: "weak" }],
  render(part) {
    const value = part.attrs?.value ?? "220";
    const colors = resistorBands(value) ?? [];
    const bands = colors.map((color, index) =>
      `<rect x="${[1.9, 2.5, 3.1, 3.9][index] * G}" y="${0.55 * G}" width="${0.28 * G}" height="${0.9 * G}" fill="${BAND_HEX[color]}" class="resistor-band" data-color="${color}" />`).join("");
    return `
      <g class="part-resistor">
        <line x1="0" y1="${G}" x2="${6 * G}" y2="${G}" class="lead" />
        <rect x="${1.4 * G}" y="${0.55 * G}" width="${3.2 * G}" height="${0.9 * G}" rx="${0.45 * G}" fill="#d7c39b" stroke="#a48b5c" stroke-width="0.6" />
        ${bands}
        <text x="${3 * G}" y="${1.95 * G}" class="part-value">${escapeXml(formatOhms(value))}</text>
      </g>`;
  },
};

const pushbutton = {
  title: "Pushbutton",
  kind: "pushbutton",
  category: "Inputs",
  status: "simulated",
  idPrefix: "btn",
  description: "Connects its two pins while held. Wired between a GPIO and GND it drives the input LOW through the GPIO model.",
  size: { width: 4 * G, height: 4 * G },
  defaultAttrs: { color: "gray" },
  pins: [
    { name: "1", x: 0, y: 3 * G },
    { name: "2", x: 4 * G, y: 3 * G },
  ],
  // Closed (a strong connection) only while held.
  links: (part, inputs) => (inputs?.pressed?.has(part.id) ? [{ a: "1", b: "2" }] : []),
  interactive: true,
  render(part, state = {}) {
    const pressed = state.pressed === true;
    return `
      <g class="part-pushbutton${pressed ? " pressed" : ""}">
        <line x1="0" y1="${3 * G}" x2="${0.5 * G}" y2="${3 * G}" class="lead" />
        <line x1="${3.5 * G}" y1="${3 * G}" x2="${4 * G}" y2="${3 * G}" class="lead" />
        <rect x="${0.4 * G}" y="${0.4 * G}" width="${3.2 * G}" height="${3.2 * G}" rx="2" fill="#2b2f36" stroke="#14171c" stroke-width="0.8" />
        <circle cx="${0.75 * G}" cy="${0.75 * G}" r="1.4" fill="#5b6270" /><circle cx="${3.25 * G}" cy="${0.75 * G}" r="1.4" fill="#5b6270" />
        <circle cx="${0.75 * G}" cy="${3.25 * G}" r="1.4" fill="#5b6270" /><circle cx="${3.25 * G}" cy="${3.25 * G}" r="1.4" fill="#5b6270" />
        <circle cx="${2 * G}" cy="${2 * G}" r="${1.05 * G}" class="button-cap" />
      </g>`;
  },
};

const potentiometer = {
  title: "Potentiometer",
  kind: "potentiometer",
  category: "Inputs",
  status: "simulated",
  idPrefix: "pot",
  description: "Ideal voltage divider: wire VCC to 3.3V, GND to GND, and SIG to an ADC pin (PE0–PE5, PD0–PD3, PB4–PB5), or to an LCD's V0 to set its contrast. Set the knob position below; the ADC model samples the wiper voltage.",
  size: { width: 6 * G, height: 5 * G },
  defaultAttrs: { value: "10k", position: 50 },
  pins: [
    { name: "GND", x: 1 * G, y: 5 * G, label: "GND (ground end)" },
    { name: "SIG", x: 3 * G, y: 5 * G, label: "SIG / Wiper (to an ADC pin)" },
    { name: "VCC", x: 5 * G, y: 5 * G, label: "VCC (supply end)" },
  ],
  /** `state.position`: where the slider is while it is being dragged (the part's own position changes on release). */
  render(part, state = {}) {
    const position = Math.min(100, Math.max(0, Number(state.position ?? part.attrs?.position ?? 50)));
    const angle = -135 + 2.7 * (Number.isFinite(position) ? position : 50);
    // Its three terminals are drawn like the LCD's: where the wires connect, with their names on the body.
    const terminals = potentiometer.pins.map(({ name, x, y }) =>
      `<line x1="${x}" y1="${4.6 * G}" x2="${x}" y2="${y}" class="lead" />` +
      `<circle cx="${x}" cy="${y}" r="${0.32 * G}" class="pot-pad" data-terminal="${name}" /><circle cx="${x}" cy="${y}" r="${0.12 * G}" class="pot-pad-hole" />` +
      `<text x="${x}" y="${4.4 * G}" class="pin-silk">${name === "SIG" ? "SIG / Wiper" : name}</text>`).join("");
    return `
      <g class="part-pot" data-position="${Number.isFinite(position) ? position : 50}">
        <rect x="${0.2 * G}" y="${0.2 * G}" width="${5.6 * G}" height="${4.4 * G}" rx="3" fill="#1f5fa8" stroke="#123a66" stroke-width="0.8" />
        <g class="pot-knob" data-knob="">
          <circle cx="${3 * G}" cy="${2.2 * G}" r="${1.6 * G}" fill="#e0e3e8" stroke="#9aa1ab" stroke-width="0.8" />
          <rect x="${2.85 * G}" y="${0.75 * G}" width="${0.3 * G}" height="${1.4 * G}" rx="1" fill="#4a5160"
                transform="rotate(${angle.toFixed(1)} ${3 * G} ${2.2 * G})" class="pot-pointer" />
        </g>
        <text x="${3 * G}" y="${-0.35 * G}" class="part-value">${Number.isFinite(position) ? position : 50}%</text>
        ${terminals}
      </g>`;
  },
};

/** A joystick's two wipers, and the attribute with the place of each: 0 (left, up) to 100 (right, down), 50 at the centre. */
export const JOYSTICK_AXES = Object.freeze({ VRx: "x", VRy: "y" });

/** Where a joystick's stick rests: { x, y } in percent, the centre unless its sliders hold it elsewhere. */
export function stickPosition(part) {
  const percent = (value) => (value !== undefined && Number.isFinite(Number(value)) ? Math.min(100, Math.max(0, Number(value))) : 50);
  return { x: percent(part.attrs?.x), y: percent(part.attrs?.y) };
}

/** The ways a joystick's arrows hold its stick over, clockwise from the top. */
export const STICK_WAYS = Object.freeze(["up", "right", "down", "left"]);

const STICK = Object.freeze({ x: 6 * G, y: 6.2 * G, travel: 1.5 * G }); // its centre on the module, and how far the cap moves

const joystick = {
  title: "Joystick (2 axes + button)",
  kind: "joystick",
  category: "Inputs",
  status: "simulated",
  idPrefix: "joy",
  description: "An analog thumb joystick (KY-023 type). VRx and VRy are voltages, half of VCC with the stick at the centre; SW is a push button to GND. Wire VCC to 3.3V, GND to GND, VRx and VRy to ADC pins (PE0–PE5, PD0–PD3, PB4–PB5), and SW to a GPIO pin with its pull-up on: it reads LOW while pressed.",
  size: { width: 12 * G, height: 14 * G },
  defaultAttrs: { x: 50, y: 50 },
  // In the module's order, twice the real pin spacing: the names can be read and the pins clicked.
  pins: [
    { name: "GND", x: 2 * G, y: 14 * G, use: "ground", label: "GND" },
    { name: "VCC", x: 4 * G, y: 14 * G, use: "power", label: "VCC (to 3.3V; many modules print +5V)" },
    { name: "VRx", x: 6 * G, y: 14 * G, use: "axis", label: "VRx (left–right, to an ADC pin)" },
    { name: "VRy", x: 8 * G, y: 14 * G, use: "axis", label: "VRy (up–down, to an ADC pin)" },
    { name: "SW", x: 10 * G, y: 14 * G, use: "switch", label: "SW (button to GND, to a GPIO pin)" },
  ],
  /** Where the stick goes back to when it is let go. */
  rest: stickPosition,
  // The button joins SW to the module's GND only while it is pressed.
  links: (part, inputs) => (inputs?.pressed?.has(part.id) ? [{ a: "SW", b: "GND" }] : []),
  interactive: true,
  /** During a run an arrow key holds the stick over that way on the screen, however the module is rotated; Space is SW (null). */
  keys(key, part) {
    const way = ["ArrowUp", "ArrowRight", "ArrowDown", "ArrowLeft"].indexOf(key);
    return way >= 0 ? STICK_WAYS[(way + 4 - (part.rotate ?? 0) / 90) % 4] : key === " " ? null : undefined;
  },
  /** `state.x`, `state.y`: where the stick is while it is tilted; `state.pressed`: its button is down. */
  render(part, state = {}) {
    const rest = stickPosition(part);
    const [x, y] = [state.x ?? rest.x, state.y ?? rest.y];
    const pressed = state.pressed === true;
    const cap = { x: STICK.x + ((x - 50) / 50) * STICK.travel, y: STICK.y + ((y - 50) / 50) * STICK.travel };
    // The arrows printed around the stick hold it over while they are pressed.
    const arrow = (way, i) => `
        <g class="joy-way" data-input="${way}" role="button" aria-label="Tilt ${way}" transform="translate(${STICK.x} ${STICK.y}) rotate(${i * 90})">
          <rect x="${-2 * G}" y="${-5 * G}" width="${4 * G}" height="${2.3 * G}" class="joy-way-area" />
          <path d="M${-0.75 * G} ${-3.7 * G} L0 ${-4.4 * G} L${0.75 * G} ${-3.7 * G} Z" class="joy-arrow" />
        </g>`;
    const holes = [[0.9, 0.9], [11.1, 0.9], [0.9, 10.9], [11.1, 10.9]].map(([hx, hy]) => `<circle cx="${hx * G}" cy="${hy * G}" r="${0.42 * G}" class="joy-hole" />`).join("");
    const terminals = joystick.pins.map((pin) =>
      `<circle cx="${pin.x}" cy="${pin.y}" r="${0.45 * G}" class="pot-pad" data-terminal="${pin.name}" /><circle cx="${pin.x}" cy="${pin.y}" r="${0.17 * G}" class="pot-pad-hole" />` +
      // The names stand a little further apart than their pins: GND, VCC and VRx would nearly touch.
      `<text x="${6 * G + (pin.x - 6 * G) * 1.1}" y="${12.95 * G}" class="pin-silk joy-pin joy-${pin.use}">${pin.name}</text>`).join("");
    const arc = (radius, from, to) => {
      const at = (degrees) => `${(radius * Math.cos((degrees * Math.PI) / 180)).toFixed(2)} ${(radius * Math.sin((degrees * Math.PI) / 180)).toFixed(2)}`;
      return `M${at(from)} A${radius} ${radius} 0 0 1 ${at(to)}`;
    };
    return `
      <g class="part-joystick${pressed ? " pressed" : ""}" data-x="${x}" data-y="${y}" data-pressed="${pressed}">
        <rect x="0" y="0" width="${12 * G}" height="${13.85 * G}" rx="4" class="joy-board" />
        ${holes}
        <text x="${STICK.x}" y="${1.35 * G}" class="joy-name">KY-023</text>
        <rect x="${STICK.x - 3.4 * G}" y="${STICK.y - 3.4 * G}" width="${6.8 * G}" height="${6.8 * G}" rx="3" class="joy-frame" />
        <circle cx="${STICK.x}" cy="${STICK.y}" r="${3.15 * G}" class="joy-dome" />
        <circle cx="${STICK.x}" cy="${STICK.y}" r="${2.2 * G}" class="joy-skirt" />
        ${STICK_WAYS.map(arrow).join("")}
        <line x1="${STICK.x}" y1="${STICK.y}" x2="${cap.x}" y2="${cap.y}" class="joy-shaft" />
        <g class="joy-stick" data-stick="" transform="translate(${cap.x.toFixed(2)} ${cap.y.toFixed(2)})">
          <circle cx="1" cy="2" r="${2.7 * G}" class="joy-shadow" />
          <circle r="${2.6 * G}" class="joy-cap" />
          <circle r="${2.3 * G}" class="joy-grip" />
          <path d="${arc(2.48 * G, 190, 290)}" class="joy-shine" />
          <circle r="${1.9 * G}" class="joy-dimple" />
          <path d="${arc(1.62 * G, 15, 125)}" class="joy-hollow" />
          <text y="${0.32 * G}" class="joy-sw">SW</text>
        </g>
        <text x="${6 * G}" y="${-0.45 * G}" class="part-value joy-value">X ${Math.round(x)}%  Y ${Math.round(y)}%${pressed ? "  SW" : ""}</text>
        ${terminals}
      </g>`;
  },
};

/** A rotary encoder's detents in one turn, and the quarter steps (contact changes) from one detent to the next. */
export const ENCODER_DETENTS = 20;
export const ENCODER_QUARTERS = 4;

/**
 * Which of a rotary encoder's two contacts are closed, `quarter` quarter steps clockwise from a detent. At a detent both
 * are open. Clockwise, CLK (A) closes first, then DT (B); CLK opens, then DT: counterclockwise it runs backwards, DT first.
 */
export function encoderContacts(quarter = 0) {
  const phase = ((quarter % ENCODER_QUARTERS) + ENCODER_QUARTERS) % ENCODER_QUARTERS;
  return { CLK: phase === 1 || phase === 2, DT: phase === 2 || phase === 3 };
}

const DIAL = Object.freeze({ x: 6 * G, y: 5.6 * G }); // the knob's axis on the module

const encoder = {
  title: "Rotary encoder (with push button)",
  kind: "encoder",
  category: "Inputs",
  status: "simulated",
  idPrefix: "enc",
  description: "An incremental rotary encoder module (KY-040), 20 steps a turn. Wire + to 3.3V and GND to GND: CLK and DT are HIGH at rest, through the module's pull-ups. One step clockwise takes CLK LOW first, then DT; counterclockwise, DT first. SW is a push button to GND: wire it to a GPIO pin with its pull-up on, and it reads LOW while pressed.",
  size: { width: 12 * G, height: 14 * G },
  defaultAttrs: {},
  // In the module's order, twice the real pin spacing: the names can be read and the pins clicked.
  pins: [
    { name: "CLK", x: 2 * G, y: 14 * G, use: "axis", label: "CLK (contact A, to a GPIO pin)" },
    { name: "DT", x: 4 * G, y: 14 * G, use: "axis", label: "DT (contact B, to a GPIO pin)" },
    { name: "SW", x: 6 * G, y: 14 * G, use: "switch", label: "SW (button to GND, to a GPIO pin)" },
    { name: "+", x: 8 * G, y: 14 * G, use: "power", label: "+ (to 3.3V: supplies the pull-ups of CLK and DT)" },
    { name: "GND", x: 10 * G, y: 14 * G, use: "ground", label: "GND" },
  ],
  // The module has a pull-up on CLK and on DT. Its contacts and its button join their pins to GND while they are closed.
  links(part, inputs) {
    const closed = encoderContacts(inputs?.turned?.get(part.id));
    return [
      { a: "CLK", b: "+", strength: "weak" },
      { a: "DT", b: "+", strength: "weak" },
      ...["CLK", "DT"].filter((pin) => closed[pin]).map((pin) => ({ a: pin, b: "GND" })),
      ...(inputs?.pressed?.has(part.id) ? [{ a: "SW", b: "GND" }] : []),
    ];
  },
  interactive: true,
  detents: ENCODER_DETENTS,
  /** During a run the right and up arrow keys turn it one step clockwise, left and down counterclockwise; Space is SW (null). */
  keys: (key) => ({ ArrowRight: "cw", ArrowUp: "cw", ArrowLeft: "ccw", ArrowDown: "ccw", " ": null })[key],
  /** `state.steps`: steps turned in this run, clockwise positive; `state.pressed`: its button is down. */
  render(part, state = {}) {
    const steps = state.steps ?? 0;
    const pressed = state.pressed === true;
    const at = (radius, degrees) => {
      const angle = (degrees * Math.PI) / 180;
      return `${(radius * Math.sin(angle)).toFixed(2)} ${(-radius * Math.cos(angle)).toFixed(2)}`;
    };
    const degrees = 360 / ENCODER_DETENTS;
    const ticks = Array.from({ length: ENCODER_DETENTS }, (_, n) => `M${at(2.95 * G, n * degrees)} L${at(3.2 * G, n * degrees)}`).join(" ");
    // One button beside the knob for a step each way: a curved arrow, and the way's name.
    const button = (input, x, name, sweep) => {
      const [from, to] = sweep ? [-120, 100] : [120, -100];
      const tip = sweep ? 100 : -100;
      const ahead = sweep ? 32 : -32;
      return `
        <g class="enc-step" data-input="${input}" role="button" aria-label="One step ${name}" transform="translate(${x} ${DIAL.y})">
          <rect x="${-1.15 * G}" y="${-2.3 * G}" width="${2.3 * G}" height="${4.6 * G}" rx="3" class="enc-button" />
          <path d="M${at(0.68 * G, from)} A${0.68 * G} ${0.68 * G} 0 1 ${sweep ? 1 : 0} ${at(0.68 * G, to)}" transform="translate(0 ${-0.55 * G})" class="enc-turn" />
          <path d="M${at(0.36 * G, tip)} L${at(1.02 * G, tip)} L${at(0.74 * G, tip + ahead)} Z" transform="translate(0 ${-0.55 * G})" class="enc-tip" />
          <text y="${1.75 * G}" class="enc-way">${sweep ? "CW" : "CCW"}</text>
          <title>One step ${name}</title>
        </g>`;
    };
    const terminals = encoder.pins.map((pin) =>
      `<circle cx="${pin.x}" cy="${pin.y}" r="${0.45 * G}" class="pot-pad" data-terminal="${escapeXml(pin.name)}" /><circle cx="${pin.x}" cy="${pin.y}" r="${0.17 * G}" class="pot-pad-hole" />` +
      `<text x="${pin.x}" y="${12.95 * G}" class="pin-silk joy-pin joy-${pin.use}">${escapeXml(pin.name)}</text>`).join("");
    const turned = steps === 0 ? "" : `${steps > 0 ? "+" : "−"}${Math.abs(steps)} step${Math.abs(steps) === 1 ? "" : "s"}`;
    return `
      <g class="part-encoder${pressed ? " pressed" : ""}" data-steps="${steps}" data-pressed="${pressed}">
        <rect x="0" y="0" width="${12 * G}" height="${13.85 * G}" rx="4" class="enc-board" />
        <text x="${DIAL.x}" y="${1.35 * G}" class="enc-name">KY-040</text>
        <text x="${DIAL.x}" y="${11.15 * G}" class="enc-name">${pressed ? "SW pressed" : "20 steps a turn"}</text>
        <rect x="${DIAL.x - 3.4 * G}" y="${DIAL.y - 3.4 * G}" width="${6.8 * G}" height="${6.8 * G}" rx="3" class="joy-frame" />
        <path d="${ticks}" transform="translate(${DIAL.x} ${DIAL.y})" class="enc-ticks" />
        ${button("ccw", 1.35 * G, "counterclockwise", false)}
        ${button("cw", 10.65 * G, "clockwise", true)}
        <g class="enc-dial" data-dial="" transform="translate(${DIAL.x} ${DIAL.y})">
          <circle r="${2.7 * G}" class="enc-knob" />
          <g transform="rotate(${(steps * degrees) % 360})"><rect x="${-0.2 * G}" y="${-2.6 * G}" width="${0.4 * G}" height="${1.05 * G}" rx="1.5" class="enc-mark" /></g>
          <circle r="${1.4 * G}" class="enc-cap" />
          <text y="${0.32 * G}" class="joy-sw">SW</text>
        </g>
        <text x="${DIAL.x}" y="${-0.45 * G}" class="part-value joy-value">${turned}${pressed ? "  SW" : ""}</text>
        ${terminals}
      </g>`;
  },
};

/** Light on an LDR, in lux: the slider's range (0.1 lux, a dark room, to 100,000 lux, direct sunlight). */
export const LUX_LIMITS = Object.freeze({ min: 0.1, max: 100_000, default: 100 });

/** The TMP36's rated range (°C), and where it starts. */
export const TMP36_LIMITS = Object.freeze({ min: -40, max: 125, default: 25 });

const photoresistor = {
  title: "Photoresistor (LDR)",
  kind: "ldr",
  category: "Inputs",
  status: "simulated",
  idPrefix: "ldr",
  description: "A light-dependent resistor: about 10 kΩ at 10 lux, less in more light (GL5528-type, γ = 0.7). Wire it with a fixed resistor as a divider between 3.3V and GND, and the middle to an ADC pin. Set the light below; the ADC reads the divider's voltage.",
  size: { width: 4 * G, height: 6 * G },
  defaultAttrs: { lux: LUX_LIMITS.default },
  pins: [
    { name: "1", x: 1 * G, y: 6 * G, label: "Leg 1" },
    { name: "2", x: 3 * G, y: 6 * G, label: "Leg 2" },
  ],
  // Like a resistor for logic levels: it passes a level weakly.
  links: () => [{ a: "1", b: "2", strength: "weak" }],
  /** `state.value`: the light while its slider is dragged (the part's own value changes on release). */
  render(part, state = {}) {
    const lux = Number(state.value ?? part.attrs?.lux ?? LUX_LIMITS.default);
    // The cell's face brightens with the light (log scale, 0.1 to 100,000 lux).
    const light = Math.min(1, Math.max(0, (Math.log10(Number.isFinite(lux) && lux > 0 ? lux : LUX_LIMITS.default) + 1) / 6));
    const track = [0.9, 1.5, 2.1, 2.7].map((y, i) =>
      `<path d="M${(i % 2 ? 2.85 : 1.15) * G} ${y * G} H${(i % 2 ? 1.15 : 2.85) * G}" />`).join("");
    return `
      <g class="part-ldr" data-lux="${escapeXml(String(lux))}">
        <line x1="${G}" y1="${3.4 * G}" x2="${G}" y2="${6 * G}" class="lead" />
        <line x1="${3 * G}" y1="${3.4 * G}" x2="${3 * G}" y2="${6 * G}" class="lead" />
        <circle cx="${2 * G}" cy="${1.8 * G}" r="${1.75 * G}" fill="hsl(40, 35%, ${Math.round(70 + 22 * light)}%)" stroke="#8d7a55" stroke-width="0.8" />
        <g fill="none" stroke="#b5532c" stroke-width="${0.32 * G}" stroke-linecap="round">${track}
          <path d="M${2.85 * G} ${0.9 * G} V${1.5 * G} M${1.15 * G} ${1.5 * G} V${2.1 * G} M${2.85 * G} ${2.1 * G} V${2.7 * G}" />
        </g>
        <text x="${2 * G}" y="${-0.35 * G}" class="part-value">${escapeXml(formatLux(lux))}</text>
      </g>`;
  },
};

/** "0.1 lux", "500 lux", "10,000 lux". */
export function formatLux(lux) {
  const value = Number(lux);
  if (!Number.isFinite(value)) {
    return String(lux ?? "");
  }
  const rounded = value < 10 ? Number(value.toPrecision(2)) : Math.round(Number(value.toPrecision(2)));
  return `${rounded.toLocaleString("en-US")} lux`;
}

const tmp36 = {
  title: "TMP36 temperature sensor",
  kind: "tmp36",
  category: "Inputs",
  status: "simulated",
  idPrefix: "tmp",
  description: "Analog temperature sensor (Experiment 9, Lab work 1): Vout = 0.5 V + 10 mV/°C, 0.75 V at 25 °C. Flat side facing you, legs down: +Vs (2.7–5.5 V), Vout to an ADC pin, GND. Set its temperature below.",
  size: { width: 4 * G, height: 6 * G },
  defaultAttrs: { celsius: TMP36_LIMITS.default },
  pins: [
    { name: "VS", x: 1 * G, y: 6 * G, label: "+Vs (supply, 2.7–5.5 V)" },
    { name: "VOUT", x: 2 * G, y: 6 * G, label: "Vout (0.5 V + 10 mV/°C, to an ADC pin)" },
    { name: "GND", x: 3 * G, y: 6 * G, label: "GND" },
  ],
  /** `state.value`: the temperature while its slider is dragged. */
  render(part, state = {}) {
    const celsius = Number(state.value ?? part.attrs?.celsius ?? TMP36_LIMITS.default);
    const legs = tmp36.pins.map(({ x, y }) => `<line x1="${x}" y1="${3.3 * G}" x2="${x}" y2="${y}" class="lead" />`).join("");
    return `
      <g class="part-tmp36" data-celsius="${Number.isFinite(celsius) ? celsius : TMP36_LIMITS.default}">
        ${legs}
        <path d="M${0.35 * G} ${3.4 * G} V${1.7 * G} A${1.65 * G} ${1.65 * G} 0 0 1 ${3.65 * G} ${1.7 * G} V${3.4 * G} Z" fill="#26292e" stroke="#0e1013" stroke-width="0.8" />
        <text x="${2 * G}" y="${2.45 * G}" class="part-label">TMP36</text>
        <text x="${2 * G}" y="${-0.35 * G}" class="part-value">${Number.isFinite(celsius) ? celsius : TMP36_LIMITS.default} °C</text>
        <text x="${1 * G}" y="${3.15 * G}" class="pin-silk pin-small">+Vs</text>
        <text x="${2 * G}" y="${3.15 * G}" class="pin-silk pin-small">OUT</text>
        <text x="${3 * G}" y="${3.15 * G}" class="pin-silk pin-small">GND</text>
      </g>`;
  },
};

/*
 * The HC-SR04, seen from the front as its data sheet shows it: a blue board with two silver cans, T sends the sound and
 * R receives it, and four pins at the real 2.54 mm spacing, so that it plugs into a breadboard. The drawing is this library's own.
 */
const distanceSensor = {
  title: "Distance sensor (HC-SR04)",
  kind: "distance-sensor",
  category: "Inputs",
  status: "simulated",
  needs: "distance", // the browser edition only (D-063)
  idPrefix: "sonar",
  description: "An ultrasonic sensor for distances from 2 cm to 400 cm. A HIGH pulse of at least 10 µs on TRIG starts a measurement. ECHO then goes HIGH for 58 µs for each cm. Wire VCC to 5V, GND to GND, TRIG to a pin that your code drives, and ECHO to a pin that it reads. Set the distance below, also while the program runs.",
  size: { width: 17 * G, height: 9 * G },
  defaultAttrs: { distance: SONAR.defaultCm },
  pins: [
    { name: "VCC", x: 7 * G, y: 9 * G, label: "VCC (supply: to 5V)" },
    { name: "TRIG", x: 8 * G, y: 9 * G, label: "TRIG (a HIGH pulse of 10 µs starts a measurement)" },
    { name: "ECHO", x: 9 * G, y: 9 * G, label: "ECHO (HIGH for 58 µs for each cm; it gives 5 V)" },
    { name: "GND", x: 10 * G, y: 9 * G, label: "GND" },
  ],
  /** The data sheet: 4.5 V to 5.5 V. */
  supply: Object.freeze({ minVolts: 4.5, maxVolts: 5.5 }),
  render(part) {
    const can = (x) => `
        <circle cx="${x * G}" cy="${4 * G}" r="${3.25 * G}" class="sonar-can" /><circle cx="${x * G}" cy="${4 * G}" r="${2.55 * G}" class="sonar-mesh" />
        ${[-1.5, -0.75, 0, 0.75, 1.5].map((at) => { const half = Math.sqrt(2.3 ** 2 - at ** 2); return `<path d="M${(x - half) * G} ${(4 + at) * G} H${(x + half) * G} M${(x + at) * G} ${(4 - half) * G} V${(4 + half) * G}" class="sonar-wire" />`; }).join("")}`;
    const pins = distanceSensor.pins.map(({ name, x, y }) => `<line x1="${x}" y1="${7.5 * G}" x2="${x}" y2="${y}" class="lead" />` +
      `<rect x="${x - 0.35 * G}" y="${7.3 * G}" width="${0.7 * G}" height="${0.7 * G}" class="sonar-pad" /><text transform="translate(${x + 0.27 * G} ${7.05 * G}) rotate(-90)" class="sonar-pin">${name}</text>`).join("");
    return `
      <g class="part-sonar" role="img" data-mode="idle" aria-label="Distance sensor ${escapeXml(part.id)}">
        <rect x="0" y="0" width="${17 * G}" height="${8 * G}" rx="2" class="sonar-board" />
        ${can(3.5)}${can(13.5)}
        <rect x="${7.3 * G}" y="${0.7 * G}" width="${2.4 * G}" height="${1.1 * G}" rx="${0.55 * G}" class="sonar-crystal" />
        <text x="${8.5 * G}" y="${2.95 * G}" class="sonar-name">HC-SR04</text>
        <text x="${0.55 * G}" y="${7.55 * G}" class="sonar-letter">T</text><text x="${16.45 * G}" y="${7.55 * G}" class="sonar-letter">R</text>
        ${pins}
        <text x="${8.5 * G}" y="${-0.35 * G}" class="part-value sonar-value"></text>
      </g>`;
  },
  /** `state.sonar`: { mode, text } (describeDistanceSensor()). */
  update(body, part, state = {}) {
    const { mode, text } = state.sonar ?? describeDistanceSensor(distanceOf(part), null);
    const value = body.querySelector(".sonar-value");
    const group = body.querySelector(".part-sonar");
    if (group.dataset.mode !== mode || value.textContent !== text) {
      group.dataset.mode = mode;
      group.setAttribute("aria-label", `Distance sensor ${part.id}: ${text}`);
      value.textContent = text;
    }
  },
};

/** The keypad's keys, row by row: row r and column c is KEYPAD_KEYS[4 * r + c]. */
export const KEYPAD_KEYS = Object.freeze(["1", "2", "3", "A", "4", "5", "6", "B", "7", "8", "9", "C", "*", "0", "#", "D"]);

/*
 * The keypad's drawing (outline, key sizes, positions and colors) is adapted from
 * the membrane keypad of Wokwi Elements (https://github.com/wokwi/wokwi-elements,
 * src/membrane-keypad-element.ts), used under its MIT license:
 *
 *   Copyright (c) 2020 Uri Shaked
 *
 *   Permission is hereby granted, free of charge, to any person obtaining a copy
 *   of this software and associated documentation files (the "Software"), to deal
 *   in the Software without restriction, including without limitation the rights
 *   to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 *   copies of the Software, and to permit persons to whom the Software is
 *   furnished to do so, subject to the following conditions:
 *
 *   The above copyright notice and this permission notice shall be included in all
 *   copies or substantial portions of the Software.
 *
 *   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 *   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 *   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 *   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 *   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 *   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 *   SOFTWARE.
 *
 * The same notice is in THIRD_PARTY_NOTICES.md and in the browser edition's file.
 */
const MM = G / 2.54; // world units per millimetre
const KEY_ROWS_MM = [10.7, 25, 39.3, 53.6];
const KEY_COLUMNS_MM = [7, 22, 37, 52];
const KEYPAD_PIN_NAMES = ["R1", "R2", "R3", "R4", "C1", "C2", "C3", "C4"];

const keypad = {
  title: "Keypad 4×4 (membrane)",
  kind: "keypad",
  category: "Inputs",
  status: "simulated",
  idPrefix: "keypad",
  description: "A matrix keypad, 16 keys in 4 rows and 4 columns: a held key joins its row pin (R1–R4) to its column pin (C1–C4). Wire them to GPIO pins; the firmware drives the rows and reads the columns (with pull-ups). Hold a key on the drawing while the simulation runs.",
  size: { width: 28 * G, height: 34 * G },
  defaultAttrs: {},
  pins: KEYPAD_PIN_NAMES.map((name, index) => {
    const n = Number(name[1]) - 1;
    const keys = name[0] === "R" ? KEYPAD_KEYS.slice(4 * n, 4 * n + 4) : KEYPAD_KEYS.filter((_, k) => k % 4 === n);
    return { name, x: (10 + index) * G, y: 0, label: `${name} (${name[0] === "R" ? "row" : "column"} ${n + 1}: keys ${keys.join(" ")})` };
  }),
  // A held key joins its row and its column.
  links: (part, inputs) => KEYPAD_KEYS.flatMap((key, index) =>
    inputs?.pressed?.has(`${part.id}:${key}`) ? [{ a: `R${Math.floor(index / 4) + 1}`, b: `C${(index % 4) + 1}` }] : []),
  interactive: true,
  /** `state.keys`: the keys held now. */
  render(part, state = {}) {
    const width = 28 * G / MM; // the body, in millimetres
    const left = (width - 70.336) / 2;
    const top = 34 * G - 76 * MM; // the ribbon above it, with the pins on its end
    // Keys in the library's colors: digits like the knob's cap, letters in the module blue, * and # grey.
    const keys = KEYPAD_KEYS.map((label, index) => {
      const kind = /^[0-9]$/.test(label) ? "digit" : /^[A-D]$/.test(label) ? "letter" : "symbol";
      const held = state.keys?.has(label) === true;
      const x = left + KEY_COLUMNS_MM[index % 4];
      const y = KEY_ROWS_MM[Math.floor(index / 4)] + (held ? 0.35 : 0);
      return `<g class="keypad-key keypad-${kind}${held ? " pressed" : ""}" data-input="${escapeXml(label)}" role="button" aria-pressed="${held}"
                 aria-label="Key ${escapeXml(label)}: hold to press while the simulation runs" transform="translate(${x} ${y})">
          <rect width="11.2" height="11" rx="1.6" ry="1.6" />
          <text x="5.6" y="7.9" class="keypad-label">${escapeXml(label)}</text>
        </g>`;
    }).join("");
    // The ribbon from the body up to the connector: one conductor per pin. The pins are header pads, named below them.
    const ribbon = KEYPAD_PIN_NAMES.map((name, index) => {
      const x = (10 + index) * G;
      return `<line x1="${x}" y1="${1.6 * G}" x2="${x}" y2="${top + 2}" stroke="#9aa1ab" stroke-width="${0.18 * G}" />` +
        `<circle cx="${x}" cy="0" r="${0.32 * G}" class="pot-pad" /><circle cx="${x}" cy="0" r="${0.12 * G}" class="pot-pad-hole" />` +
        `<text x="${x}" y="${1.2 * G}" class="pin-silk">${name}</text>`;
    }).join("");
    return `
      <g class="part-keypad">
        <rect x="${9.5 * G}" y="0" width="${8 * G}" height="${top + 2}" rx="1.5" fill="#2b2f36" stroke="#14171c" stroke-width="0.6" />
        ${ribbon}
        <g transform="translate(0 ${top}) scale(${MM})" font-family="sans-serif" font-size="7.4" text-anchor="middle">
          <rect x="0" y="0" width="${width}" height="76" rx="4" ry="4" fill="#2b2f36" stroke="#14171c" stroke-width="0.25" />
          <rect x="${left + 2.78}" y="3.25" width="65" height="68.6" rx="3" ry="3" fill="none" stroke="#5b6270" stroke-width="0.5" />
          ${keys}
        </g>
      </g>`;
  },
};

/*
 * The 7-segment display's digit (the outline of each segment, the decimal point and
 * where they sit in the package) is adapted from the 7-segment display of Wokwi
 * Elements (src/7segment-element.ts), and the DIP switch's layout (slots, knobs, the
 * ON mark and the numbers) from its 8-way DIP switch (src/dip-switch-8-element.ts),
 * both under the MIT license quoted above the keypad (Copyright (c) 2020 Uri Shaked).
 * Their bodies, pins, colors and labels are drawn in this library's style.
 */
const SEGMENT_SHAPES = Object.freeze({
  A: "2 0 8 0 9 1 8 2 2 2 1 1",
  B: "10 2 10 8 9 9 8 8 8 2 9 1",
  C: "10 10 10 16 9 17 8 16 8 10 9 9",
  D: "8 18 2 18 1 17 2 16 8 16 9 17",
  E: "0 16 0 10 1 9 2 10 2 16 1 17",
  F: "0 8 0 2 1 1 2 2 2 8 1 9",
  G: "2 8 8 8 9 9 8 10 2 10 1 9",
});

/** A 7-segment display's lights, in the order of a segment byte (bit 0 is A, bit 7 the decimal point). */
export const SEGMENTS = Object.freeze(["A", "B", "C", "D", "E", "F", "G", "DP"]);

/** How the LEDs of a 7-segment display or an RGB LED share their common pin. */
export const COMMON_KINDS = Object.freeze(["cathode", "anode"]);

const SEGMENT_NAMES = Object.freeze({
  A: "top", B: "upper right", C: "lower right", D: "bottom", E: "lower left", F: "upper left", G: "middle", DP: "decimal point",
});

/** Each light of a part with a common pin, as an LED: { name, anode, cathode } (pin names). */
function commonLights(names, common, part) {
  return names.map((name) => (part.attrs?.common === "anode"
    ? { name, anode: common, cathode: name }
    : { name, anode: name, cathode: common }));
}

const SEGMENT_OFF = "#3a3f47";
const sevenSegment = {
  title: "7-segment display",
  kind: "seven-segment",
  category: "Displays",
  status: "simulated",
  idPrefix: "seg",
  description: "One digit with a decimal point: segments A–G and DP are LEDs sharing a common pin (COM, on both rows, joined inside). Common cathode: COM to GND, and a segment lights while its pin is HIGH. Common anode: COM to 3.3V, and a segment lights while its pin is LOW. Add a series resistor, on each segment or on COM.",
  size: { width: 6 * G, height: 10 * G },
  defaultAttrs: { common: "cathode", color: "red" },
  pins: [
    ...["G", "F", "COM1", "A", "B"].map((name, i) => ({ name, x: (1 + i) * G, y: 0 })),
    ...["E", "D", "COM2", "C", "DP"].map((name, i) => ({ name, x: (1 + i) * G, y: 10 * G })),
  ].map((pin) => ({
    ...pin,
    label: pin.name.startsWith("COM") ? "COM (common pin; both COM pins are joined inside)" : `${pin.name} (${SEGMENT_NAMES[pin.name]} segment)`.replace("decimal point segment", "decimal point"),
  })),
  links: () => [{ a: "COM1", b: "COM2" }],
  lights: (part) => commonLights(SEGMENTS, "COM1", part),
  /** `state.lights`: { A: true, ... } for the segments lit now. */
  render(part, state = {}) {
    const color = LED_COLORS[part.attrs?.color] ?? LED_COLORS.red;
    const anode = part.attrs?.common === "anode";
    const lit = SEGMENTS.filter((name) => state.lights?.[name] === true);
    const look = (name) => (lit.includes(name)
      ? `fill="${color.glow}" stroke="${color.glow}" stroke-opacity="0.45" stroke-width="0.7"`
      : `fill="${SEGMENT_OFF}"`);
    const segments = Object.entries(SEGMENT_SHAPES)
      .map(([name, points]) => `<polygon points="${points}" ${look(name)} data-segment="${name}" />`).join("");
    // The package (12.55 × 20.5 mm in the original), centred on the body.
    const ox = 0.2 * G + (5.6 * G - 12.55 * MM) / 2;
    const oy = 0.9 * G + (8.2 * G - 20.5 * MM) / 2;
    const pads = sevenSegment.pins.map(({ name, x, y }) => {
      const top = y === 0;
      return `<line x1="${x}" y1="${top ? 0 : 9.1 * G}" x2="${x}" y2="${top ? 0.9 * G : 10 * G}" class="lead" />` +
        `<circle cx="${x}" cy="${y}" r="${0.32 * G}" class="pot-pad" /><circle cx="${x}" cy="${y}" r="${0.12 * G}" class="pot-pad-hole" />` +
        `<text x="${x}" y="${top ? 1.55 * G : 8.85 * G}" class="pin-silk">${name.startsWith("COM") ? "COM" : name}</text>`;
    }).join("");
    return `
      <g class="part-7seg" data-common="${anode ? "anode" : "cathode"}" data-lit="${lit.join(" ")}">
        <rect x="${0.2 * G}" y="${0.9 * G}" width="${5.6 * G}" height="${8.2 * G}" rx="2" fill="#202328" stroke="#0e1013" stroke-width="0.8" />
        <g transform="translate(${ox} ${oy}) scale(${MM})">
          <g transform="skewX(-8) translate(3.5 2.4) scale(0.81)">${segments}</g>
          <circle cx="10.9" cy="16" r="0.89" ${look("DP")} data-segment="DP" />
        </g>
        ${pads}
        <text x="${5.35 * G}" y="${2.75 * G}" class="pin-silk pin-small" data-common-mark>${anode ? "CA" : "CC"}</text>
      </g>`;
  },
};

/*
 * A four-digit display: four of the digits above in one package, wired as the
 * 5641AS (common cathode) and 5641BS (common anode) are, the usual 0.56" displays
 * with 12 pins in two rows of six at 0.1" (seen from the front, pin 1 at the
 * bottom left):
 *
 *   top     12 DIG1   11 A   10 F   9 DIG2   8 DIG3   7 B
 *   bottom   1 E       2 D    3 DP   4 C      5 G      6 DIG4
 *
 * Each segment line (A-G, DP) goes to that segment of all four digits; each
 * digit has its own common pin (DIG1-DIG4). So the firmware shows a number by
 * multiplexing: the segments of one digit on the lines, that digit selected,
 * then the next, a few milliseconds each. The page shows what the eye would
 * see of that (multiplexed: true, multiplex.js).
 */
const FOUR_DIGIT_ROWS = Object.freeze({
  top: Object.freeze([["DIG1", 12], ["A", 11], ["F", 10], ["DIG2", 9], ["DIG3", 8], ["B", 7]]),
  bottom: Object.freeze([["E", 1], ["D", 2], ["DP", 3], ["C", 4], ["G", 5], ["DIG4", 6]]),
});

/** A four-digit display's lights: "1A" is segment A of digit 1 (the leftmost), "4DP" the decimal point of digit 4. */
export const FOUR_DIGIT_LIGHTS = Object.freeze([1, 2, 3, 4].flatMap((digit) => SEGMENTS.map((segment) => `${digit}${segment}`)));

/** The characters a segment pattern (bit 0 is A, bit 6 is G) is read as. */
const GLYPHS = new Map([
  [0x3f, "0"], [0x06, "1"], [0x5b, "2"], [0x4f, "3"], [0x66, "4"], [0x6d, "5"], [0x7d, "6"], [0x07, "7"], [0x7f, "8"], [0x6f, "9"],
  [0x7c, "6"], [0x27, "7"], [0x67, "9"], [0x00, " "], [0x40, "-"], [0x77, "A"], [0x39, "C"], [0x5e, "d"], [0x79, "E"], [0x71, "F"],
]);

/**
 * What a four-digit display reads, from the names of its lit lights: "12.34",
 * " 0.00", "--" for dashes; "?" for a digit whose segments make no character.
 */
export function readDigits(lit) {
  const on = new Set(lit);
  return [1, 2, 3, 4].map((digit) => readDigit(on, digit)).join("");
}

/** One digit (1-4) of readDigits(), from the set of lit lights: "4", "0.", " ". */
function readDigit(on, digit) {
  const pattern = SEGMENTS.slice(0, 7).reduce((byte, segment, bit) => byte | (on.has(`${digit}${segment}`) ? 1 << bit : 0), 0);
  return (GLYPHS.get(pattern) ?? "?") + (on.has(`${digit}DP`) ? "." : "");
}

const DIGIT_MM = 12.55; // one digit's width in the package, as the single digit's
const fourDigitSegment = {
  title: "4-digit 7-segment display",
  kind: "seven-segment-4",
  category: "Displays",
  status: "simulated",
  idPrefix: "disp",
  multiplexed: true,
  description: "Four digits with decimal points in one package, pinned as a 5641AS (common cathode) or 5641BS (common anode). Each segment line (A–G, DP) goes to that segment of all four digits, and each digit has its own common pin (DIG1–DIG4). The firmware multiplexes: it puts one digit's pattern on the segment lines, selects that digit, and moves on to the next every few milliseconds. Each digit lit at least 50 times a second, all four look lit. Common cathode: a segment lights while its line is HIGH and its digit's DIG pin is LOW. Common anode: line LOW and DIG pin HIGH. Add series resistors, on each segment line or on each DIG pin.",
  sharing: (common) => `Four digits on shared segment lines, common ${common}: multiplexed (logic-level model)`,
  commonTitles: Object.freeze({ cathode: "common cathode, 5641AS (a LOW DIG pin selects its digit)", anode: "common anode, 5641BS (a HIGH DIG pin selects its digit)" }),
  size: { width: 21 * G, height: 13 * G },
  defaultAttrs: { common: "cathode", color: "red" },
  pins: [
    ...FOUR_DIGIT_ROWS.top.map(([name, number], i) => ({ name, number, x: (8 + i) * G, y: 0 })),
    ...FOUR_DIGIT_ROWS.bottom.map(([name, number], i) => ({ name, number, x: (8 + i) * G, y: 13 * G })),
  ].map(({ name, number, x, y }) => {
    const digit = /^DIG(\d)$/.exec(name)?.[1];
    const label = digit
      ? `${name} (pin ${number}: digit ${digit}${{ 1: ", the leftmost", 4: ", the rightmost" }[digit] ?? ""}, its common pin)`
      : name === "DP"
        ? `DP (pin ${number}: the decimal point of every digit)`
        : `${name} (pin ${number}: the ${SEGMENT_NAMES[name]} segment of every digit)`;
    return { name, number, x, y, label };
  }),
  lights: (part) => FOUR_DIGIT_LIGHTS.map((name) => {
    const digit = `DIG${name[0]}`;
    const segment = name.slice(1);
    return part.attrs?.common === "anode" ? { name, anode: digit, cathode: segment } : { name, anode: segment, cathode: digit };
  }),
  /** What it reads, for the inspector: 'Shows "12.34"'. */
  readout: (lit) => `Shows "${readDigits(lit)}"`,
  /** `state.lights`: { "1A": true, ... } for the lights seen lit now. */
  render(part, state = {}) {
    const color = LED_COLORS[part.attrs?.color] ?? LED_COLORS.red;
    const anode = part.attrs?.common === "anode";
    const lit = FOUR_DIGIT_LIGHTS.filter((name) => state.lights?.[name] === true);
    const on = new Set(lit);
    const look = (name) => (on.has(name)
      ? `fill="${color.glow}" stroke="${color.glow}" stroke-opacity="0.45" stroke-width="0.7"`
      : `fill="${SEGMENT_OFF}"`);
    // The four digits, each drawn as the single digit is, side by side on a darker face.
    const digits = [1, 2, 3, 4].map((digit, index) => {
      const segments = Object.entries(SEGMENT_SHAPES)
        .map(([name, points]) => `<polygon points="${points}" ${look(`${digit}${name}`)} data-segment="${name}" />`).join("");
      return `<g data-digit="${digit}" data-shows="${escapeXml(readDigit(on, digit))}" transform="translate(${(index * DIGIT_MM).toFixed(2)} 0)">` +
        `<g transform="skewX(-8) translate(3.5 2.4) scale(0.81)">${segments}</g>` +
        `<circle cx="10.9" cy="16" r="0.89" ${look(`${digit}DP`)} data-segment="DP" /></g>`;
    }).join("");
    const faceX = 0.6 * G;
    const faceY = 2.15 * G;
    const faceWidth = 19.8 * G;
    const faceHeight = 8.85 * G;
    const ox = faceX + (faceWidth - 4 * DIGIT_MM * MM) / 2;
    const oy = faceY + (faceHeight - 20.5 * MM) / 2 + 0.6 * MM; // the digit sits high in its box: centred by eye
    const pads = fourDigitSegment.pins.map(({ name, x, y }) => {
      const top = y === 0;
      const select = name.startsWith("DIG");
      return `<line x1="${x}" y1="${top ? 0 : 12.1 * G}" x2="${x}" y2="${top ? 0.9 * G : 13 * G}" class="lead" />` +
        `<circle cx="${x}" cy="${y}" r="${0.32 * G}" class="pot-pad" /><circle cx="${x}" cy="${y}" r="${0.12 * G}" class="pot-pad-hole" />` +
        `<text x="${x}" y="${top ? 1.68 * G : 11.82 * G}" class="pin-silk${select ? " pin-small pin-select" : ""}">${name}</text>`;
    }).join("");
    return `
      <g class="part-7seg4" data-common="${anode ? "anode" : "cathode"}" data-lit="${lit.join(" ")}" data-shows="${escapeXml(readDigits(lit))}">
        <rect x="${0.2 * G}" y="${0.9 * G}" width="${20.6 * G}" height="${11.2 * G}" rx="2.4" fill="#202328" stroke="#0e1013" stroke-width="0.8" />
        <rect x="${faceX}" y="${faceY}" width="${faceWidth}" height="${faceHeight}" rx="1.6" fill="#15181c" />
        <g transform="translate(${ox.toFixed(2)} ${oy.toFixed(2)}) scale(${MM})">${digits}</g>
        ${pads}
        <text x="${0.7 * G}" y="${1.68 * G}" class="pin-silk pin-small left pin-mark">${anode ? "5641BS" : "5641AS"}</text>
        <text x="${20.3 * G}" y="${1.68 * G}" class="pin-silk pin-small pin-mark" style="text-anchor: end" data-common-mark>${anode ? "CA" : "CC"}</text>
      </g>`;
  },
};

/*
 * An 8×8 LED matrix, wired as the 1088AS (rows are cathodes, columns anodes) and
 * the 1088BS (the other way round) are: 3 mm LEDs 4 mm apart in a 32 × 32 mm body
 * with 16 pins in two rows of eight at 0.1" (seen from the front, pin 1 at the
 * bottom left). The makers' pin order is not the order of the rows and columns:
 *
 *   top     16 C8   15 C7   14 R2   13 C1   12 R4   11 C6   10 C4   9 R1
 *   bottom   1 R5    2 R7    3 C2    4 C3    5 R8    6 C5    7 R6   8 R3
 *
 * An LED sits where a row line crosses a column line, so 16 pins reach 64 LEDs and
 * a picture needs multiplexing: one column (or row) at a time, a millisecond or two
 * each. The page shows what the eye would see of that (multiplexed: true, multiplex.js).
 */
const MATRIX_ROWS = Object.freeze({
  top: Object.freeze([["C8", 16], ["C7", 15], ["R2", 14], ["C1", 13], ["R4", 12], ["C6", 11], ["C4", 10], ["R1", 9]]),
  bottom: Object.freeze([["R5", 1], ["R7", 2], ["C2", 3], ["C3", 4], ["R8", 5], ["C5", 6], ["R6", 7], ["R3", 8]]),
});
const EIGHT = Object.freeze([1, 2, 3, 4, 5, 6, 7, 8]);

/** An LED matrix's lights, row by row: "R1C1" is the top left LED, "R8C8" the bottom right one. */
export const MATRIX_LIGHTS = Object.freeze(EIGHT.flatMap((row) => EIGHT.map((column) => `R${row}C${column}`)));

/** The picture made by the lit lights: eight rows of "#" (lit) and "." (dark), top row first. */
export function readMatrix(lit) {
  const on = new Set(lit);
  return EIGHT.map((row) => EIGHT.map((column) => (on.has(`R${row}C${column}`) ? "#" : ".")).join(""));
}

const ledMatrix = {
  title: "LED matrix (8×8)",
  kind: "led-matrix",
  category: "Displays",
  status: "simulated",
  idPrefix: "matrix",
  multiplexed: true,
  description: "64 LEDs in 8 rows (R1–R8, top to bottom) and 8 columns (C1–C8, left to right), pinned as a 1088AS or 1088BS: the pins are not in row or column order, as on the real part. Each LED sits between its row pin and its column pin. 1088AS: it lights while its column is HIGH and its row is LOW. 1088BS: row HIGH and column LOW. The firmware multiplexes: it puts one column's pattern on the row pins, switches that column on, and moves on to the next every millisecond or two. Add a series resistor on each row pin (scanning by columns) or each column pin (scanning by rows).",
  commonTitles: Object.freeze({ cathode: "row cathode, 1088AS (row LOW, column HIGH)", anode: "row anode, 1088BS (row HIGH, column LOW)" }),
  sharing: (common) => `LED matrix, rows are ${common}s: multiplexed (logic-level model)`,
  size: { width: 15 * G, height: 18 * G },
  defaultAttrs: { common: "cathode", color: "red" },
  pins: [
    ...MATRIX_ROWS.top.map(([name, number], i) => ({ name, number, x: (4 + i) * G, y: 0 })),
    ...MATRIX_ROWS.bottom.map(([name, number], i) => ({ name, number, x: (4 + i) * G, y: 18 * G })),
  ].map((pin) => {
    const n = pin.name[1];
    const place = pin.name[0] === "R" ? { 1: ", the top one", 8: ", the bottom one" } : { 1: ", the leftmost", 8: ", the rightmost" };
    return { ...pin, label: `${pin.name} (pin ${pin.number}: ${pin.name[0] === "R" ? "row" : "column"} ${n}${place[n] ?? ""})` };
  }),
  lights: (part) => MATRIX_LIGHTS.map((name) => {
    const [row, column] = [name.slice(0, 2), name.slice(2)];
    return part.attrs?.common === "anode" ? { name, anode: row, cathode: column } : { name, anode: column, cathode: row };
  }),
  /** For the inspector and the tooltip: "12 of 64 LEDs lit". */
  readout: (lit) => (lit.length ? `${lit.length} of 64 LEDs lit` : "No LED lit"),
  /** `state.lights`: { R1C1: true, ... } for the lights seen lit now. */
  render(part, state = {}) {
    const color = LED_COLORS[part.attrs?.color] ?? LED_COLORS.red;
    const anode = part.attrs?.common === "anode";
    const lit = MATRIX_LIGHTS.filter((name) => state.lights?.[name] === true);
    const on = new Set(lit);
    const face = { x: 1.5 * G, y: 3.3 * G, side: 12 * G };
    const at = (n) => (0.75 + 1.5 * (n - 1)) * G; // 4 mm apart in the part; 1.5 grid steps here
    const dots = EIGHT.flatMap((row) => EIGHT.map((column) => {
      const name = `R${row}C${column}`;
      const [cx, cy] = [face.x + at(column), face.y + at(row)];
      return on.has(name)
        ? `<circle cx="${cx}" cy="${cy}" r="${0.56 * G}" fill="${color.glow}" stroke="${color.glow}" stroke-opacity="0.4" stroke-width="1.6" data-light="${name}" />`
        : `<circle cx="${cx}" cy="${cy}" r="${0.56 * G}" fill="${SEGMENT_OFF}" data-light="${name}" />`;
    })).join("");
    const labels = EIGHT.map((n) =>
      `<text x="${face.x + at(n)}" y="${3 * G}" class="pin-silk matrix-column">C${n}</text>` +
      `<text x="${0.86 * G}" y="${face.y + at(n) + 0.29 * G}" class="pin-silk matrix-row">R${n}</text>`).join("");
    const pads = ledMatrix.pins.map(({ name, x, y }) => {
      const top = y === 0;
      return `<line x1="${x}" y1="${top ? 0 : 17.1 * G}" x2="${x}" y2="${top ? 0.9 * G : 18 * G}" class="lead" />` +
        `<circle cx="${x}" cy="${y}" r="${0.32 * G}" class="pot-pad" /><circle cx="${x}" cy="${y}" r="${0.12 * G}" class="pot-pad-hole" />` +
        `<text x="${x}" y="${top ? 1.74 * G : 16.76 * G}" class="pin-silk ${name[0] === "R" ? "matrix-row" : "matrix-column"} matrix-pin">${name}</text>`;
    }).join("");
    return `
      <g class="part-matrix" data-common="${anode ? "anode" : "cathode"}" data-lit="${lit.length}" data-picture="${readMatrix(lit).join("/")}">
        <rect x="${0.2 * G}" y="${0.9 * G}" width="${14.6 * G}" height="${16.2 * G}" rx="2.4" fill="#202328" stroke="#0e1013" stroke-width="0.8" />
        <rect x="${face.x}" y="${face.y}" width="${face.side}" height="${face.side}" rx="1.6" fill="#101317" />
        ${dots}${labels}${pads}
        <text x="${0.6 * G}" y="${1.7 * G}" class="pin-silk left pin-mark">${anode ? "1088BS" : "1088AS"}</text>
        <text x="${14.4 * G}" y="${1.7 * G}" class="pin-silk pin-mark" style="text-anchor: end" data-common-mark>${anode ? "CA" : "CC"}</text>
      </g>`;
  },
};

/** What each color of an RGB LED adds to the light seen (R+G is yellow, all three white). */
const RGB_MIX = Object.freeze({ R: [255, 60, 60], G: [60, 230, 90], B: [70, 120, 255] });
const RGB_LABEL = Object.freeze({ R: "#c62828", COM: "#37474f", G: "#2e7d32", B: "#1565c0" });

const rgbLed = {
  title: "RGB LED",
  kind: "rgb-led",
  category: "Outputs",
  status: "simulated",
  idPrefix: "rgb",
  description: "Red, green and blue LEDs in one diffused package with a common pin (COM, the longest leg). Common cathode: COM to GND, and a color lights while its pin is HIGH. Common anode: COM to 3.3V, and a color lights while its pin is LOW. Use a series resistor for each color; colors lit together mix.",
  size: { width: 5 * G, height: 6 * G },
  defaultAttrs: { common: "cathode" },
  pins: [
    { name: "R", x: 1 * G, y: 6 * G, label: "R (red)" },
    { name: "COM", x: 2 * G, y: 6 * G, label: "COM (common pin, the longest leg)" },
    { name: "G", x: 3 * G, y: 6 * G, label: "G (green)" },
    { name: "B", x: 4 * G, y: 6 * G, label: "B (blue)" },
  ],
  lights: (part) => commonLights(["R", "G", "B"], "COM", part),
  /** `state.lights`: { R: true, ... } for the colors lit now; `state.glow`: { R: 0.5, ... } how bright one on PWM looks, 0 to 1. */
  render(part, state = {}) {
    const anode = part.attrs?.common === "anode";
    const glow = Object.fromEntries(["R", "G", "B"].map((name) => [name, state.lights?.[name] === true ? state.glow?.[name] ?? 1 : 0]));
    const lit = ["R", "G", "B"].filter((name) => glow[name] > 0);
    const brightest = Math.max(...Object.values(glow));
    const dimmed = lit.length > 0 && brightest < 1;
    // The color is that of the lights against the brightest one; how strong it shows is the brightest one's.
    const mix = lit.length
      ? `rgb(${[0, 1, 2].map((i) => Math.min(255, Math.round(lit.reduce((sum, name) => sum + (RGB_MIX[name][i] * glow[name]) / brightest, 0)))).join(", ")})`
      : null;
    const dome = `M${0.5 * G} ${3.3 * G} V${2.2 * G} A${2 * G} ${2 * G} 0 0 1 ${4.5 * G} ${2.2 * G} V${3.3 * G} Z`;
    const legs = rgbLed.pins.map(({ x, y }) => `<line x1="${x}" y1="${3.4 * G}" x2="${x}" y2="${y}" class="lead" />`).join("");
    const names = rgbLed.pins.map(({ name, x }) =>
      `<text x="${x}" y="${3.0 * G}" class="pin-silk pin-on-body" style="fill: ${RGB_LABEL[name]}">${name === "COM" ? (anode ? "+" : "−") : name}</text>`).join("");
    return `
      <g class="part-rgb${mix ? " lit" : ""}" data-common="${anode ? "anode" : "cathode"}" data-lit="${lit.join(" ")}">
        ${legs}
        ${mix ? `<circle cx="${2.5 * G}" cy="${1.9 * G}" r="${3 * G}" fill="${mix}" class="led-glow"${dimmed ? ` style="opacity: ${haloOf(brightest)}"` : ""} />` : ""}
        <path d="${dome}"
              fill="${dimmed ? "#e8eaed" : mix ?? "#e8eaed"}" fill-opacity="${mix && !dimmed ? 0.95 : 0.62}" stroke="rgba(0,0,0,0.35)" stroke-width="0.6" />${dimmed ? `<path d="${dome}" fill="${mix}" fill-opacity="${lightOf(brightest)}" class="led-dimmed" />` : ""}
        <rect x="${0.3 * G}" y="${3.15 * G}" width="${4.4 * G}" height="${0.35 * G}" rx="1" fill="#d0d4da" opacity="0.9" />
        ${names}
        <path d="M${1.1 * G} ${1.2 * G} q ${0.45 * G} ${-0.75 * G} ${1.4 * G} ${-0.85 * G}" stroke="#fff" stroke-opacity="0.55" stroke-width="1.2" fill="none" />
        <text x="${2.5 * G}" y="${-0.35 * G}" class="part-value">Common ${anode ? "anode" : "cathode"}</text>
      </g>`;
  },
};

/** The positions of a DIP switch, switch 1 first: true while it is ON. */
export function dipStates(part) {
  const stored = String(part.attrs?.switches ?? "");
  return Array.from({ length: 8 }, (_, i) => stored[i] === "1");
}

const dipSwitch = {
  title: "DIP switch (8 positions)",
  kind: "dip-switch",
  category: "Inputs",
  status: "simulated",
  idPrefix: "dip",
  description: "Eight slide switches: switch n joins its pins nb (top row) and na (bottom row) while it is ON, slid up toward ON. Typical wiring: one pin of each switch to a GPIO with its pull-up enabled and the other to GND, so an ON switch reads 0. Flip a switch on the drawing while the simulation runs, or tick it below.",
  size: { width: 9 * G, height: 5 * G },
  defaultAttrs: { switches: "00000000" },
  pins: [
    ...Array.from({ length: 8 }, (_, i) => ({ name: `${i + 1}b`, x: (1 + i) * G, y: 0, label: `${i + 1}b (switch ${i + 1}, top row)` })),
    ...Array.from({ length: 8 }, (_, i) => ({ name: `${i + 1}a`, x: (1 + i) * G, y: 5 * G, label: `${i + 1}a (switch ${i + 1}, bottom row)` })),
  ],
  // An ON switch joins its two pins (a strong connection), like a held pushbutton.
  links: (part) => dipStates(part).flatMap((on, i) => (on ? [{ a: `${i + 1}a`, b: `${i + 1}b` }] : [])),
  interactive: true,
  render(part) {
    const states = dipStates(part);
    const switches = states.map((on, i) => {
      const x = (1 + i) * G;
      return `<g class="dip-toggle${on ? " on" : ""}" data-input="${i + 1}" role="switch" aria-checked="${on}"
                 aria-label="Switch ${i + 1}: ${on ? "ON" : "OFF"}; click it to flip it while the simulation runs">
          <rect x="${x - 3.3}" y="15" width="6.6" height="19.4" fill="transparent" />
          <rect x="${x - 2.9}" y="18.2" width="5.8" height="13" rx="0.8" class="dip-slot" />
          <rect x="${x - 2.6}" y="${on ? 18.7 : 24.7}" width="5.2" height="6" rx="1" class="dip-knob" />
        </g>`;
    }).join("");
    const pads = dipSwitch.pins.map(({ x, y }) =>
      `<line x1="${x}" y1="${y === 0 ? 0 : 43.6}" x2="${x}" y2="${y === 0 ? 5.5 : 5 * G}" class="lead" />` +
      `<circle cx="${x}" cy="${y}" r="${0.32 * G}" class="pot-pad" /><circle cx="${x}" cy="${y}" r="${0.12 * G}" class="pot-pad-hole" />`).join("");
    const numbers = states.map((_, i) => `<text x="${(1 + i) * G}" y="40.4" class="dip-text">${i + 1}</text>`).join("");
    return `
      <g class="part-dip" data-switches="${states.map(Number).join("")}">
        ${pads}
        <rect x="${0.2 * G}" y="5.5" width="${8.6 * G}" height="38.1" rx="1.5" fill="#1f5fa8" stroke="#123a66" stroke-width="0.8" />
        <text x="${0.45 * G}" y="13.6" class="dip-text dip-on">ON ↑</text>
        ${numbers}
        ${switches}
      </g>`;
  },
};

/*
 * The L293D quadruple half-H driver in its 16-pin DIP (NE package), pinned as TI's
 * data sheet has it (SLRS008D, section 5), seen from above with the notch up:
 *
 *   1  1,2EN   VCC1  16
 *   2  1A        4A  15
 *   3  1Y        4Y  14
 *   4  GND      GND  13
 *   5  GND      GND  12
 *   6  2Y        3Y  11
 *   7  2A        3A  10
 *   8  VCC2   3,4EN   9
 *
 * Each output follows its input while its enable is HIGH and is off (high
 * impedance) while it is LOW (Table 1); two of them make an H-bridge for one motor
 * (Table 3). netlist.js compileDrives() applies this. The drawing is this library's own.
 */
const L293D_PINS = Object.freeze([
  ["1,2EN", "enable", "enable of outputs 1Y and 2Y: HIGH turns them on, a PWM signal here sets the speed"],
  ["1A", "input", "input: sets output 1Y"],
  ["1Y", "output", "output: to one motor terminal"],
  ["GND4", "ground", "ground; the four GND pins are joined inside"],
  ["GND5", "ground", "ground; the four GND pins are joined inside"],
  ["2Y", "output", "output: to the other motor terminal"],
  ["2A", "input", "input: sets output 2Y"],
  ["VCC2", "power", "motor supply, 4.5 V to 36 V"],
  ["3,4EN", "enable", "enable of outputs 3Y and 4Y: HIGH turns them on, a PWM signal here sets the speed"],
  ["3A", "input", "input: sets output 3Y"],
  ["3Y", "output", "output: to one terminal of a second motor"],
  ["GND12", "ground", "ground; the four GND pins are joined inside"],
  ["GND13", "ground", "ground; the four GND pins are joined inside"],
  ["4Y", "output", "output: to the other terminal of a second motor"],
  ["4A", "input", "input: sets output 4Y"],
  ["VCC1", "power", "logic supply, 5 V"],
]);

const l293d = {
  title: "L293D motor driver (H-bridge)",
  kind: "h-bridge",
  category: "Motors",
  status: "simulated",
  idPrefix: "drv",
  description: "Two H-bridges in one 16-pin chip, pinned as in TI's data sheet: outputs 1Y and 2Y (left side) turn one motor, 3Y and 4Y (right side) a second. Wire VCC1 (logic) and VCC2 (motor supply) to 5V and a GND pin to GND. With the enable (1,2EN) HIGH, each output follows its input: 1A HIGH and 2A LOW turns the motor one way, 1A LOW and 2A HIGH the other, and equal inputs stop it fast. With the enable LOW the outputs are off and the motor runs out. PWM on the enable sets the speed.",
  size: { width: 14 * G, height: 18 * G },
  defaultAttrs: {},
  pins: L293D_PINS.map(([name, use, purpose], index) => {
    const number = index + 1;
    const left = number <= 8;
    const shown = use === "ground" ? "GND" : name;
    return { name, number, use, shown, x: left ? 0 : 14 * G, y: 2 * G * (left ? number : 17 - number), label: `${shown} (pin ${number}, ${purpose})` };
  }),
  halves: Object.freeze([
    { input: "1A", enable: "1,2EN", output: "1Y" }, { input: "2A", enable: "1,2EN", output: "2Y" },
    { input: "3A", enable: "3,4EN", output: "3Y" }, { input: "4A", enable: "3,4EN", output: "4Y" },
  ]),
  /** The recommended supply ranges (data sheet, section 6.3); the last one feeds the outputs. */
  supplies: Object.freeze([
    { pin: "VCC1", number: 16, minVolts: 4.5, maxVolts: 7, purpose: "logic supply" },
    { pin: "VCC2", number: 8, minVolts: 4.5, maxVolts: 36, purpose: "motor supply" },
  ]),
  ground: Object.freeze({ pin: "GND4", numbers: "4, 5, 12 or 13" }),
  role: (pin) => (/^\dY$/.test(pin) ? { kind: "driver" } : null),
  links: () => ["GND5", "GND12", "GND13"].map((pin) => ({ a: "GND4", b: pin })),
  render() {
    const pins = l293d.pins.map(({ number, use, shown, x, y }) => {
      const left = x === 0;
      const inward = left ? 1 : -1;
      return `<path d="M${x} ${y} H${x + inward * 1.7 * G}" class="chip-leg" />` +
        `<circle cx="${x}" cy="${y}" r="${0.32 * G}" class="pot-pad" /><circle cx="${x}" cy="${y}" r="${0.12 * G}" class="pot-pad-hole" />` +
        `<text x="${x + inward * 2.3 * G}" y="${y + 1.8}" class="chip-number">${number}</text>` +
        `<text x="${x + inward * 2.95 * G}" y="${y + 2.3}" class="chip-pin chip-${use}${left ? "" : " right"}">${shown}</text>`;
    }).join("");
    return `
      <g class="part-l293d">
        <rect x="${1.6 * G}" y="${0.7 * G}" width="${10.8 * G}" height="${16.6 * G}" rx="2.4" class="chip-body" />
        <path d="M${6.1 * G} ${0.7 * G} a${0.9 * G} ${0.9 * G} 0 0 0 ${1.8 * G} 0 Z" class="chip-notch" />
        <circle cx="${2.45 * G}" cy="${1.35 * G}" r="${0.22 * G}" class="chip-dot" />
        ${pins}
        <text transform="translate(${7 * G + 3.4} ${9 * G}) rotate(-90)" class="chip-name">L293D</text>
      </g>`;
  },
};

/** What a motor's drawing says: "Forward 60%", "Stopped"; nothing while no simulation runs. */
export function motorText(motion) {
  return !motion ? "" : motion.percent === 0 ? "Stopped" : `${motion.percent > 0 ? "Forward" : "Reverse"} ${Math.abs(motion.percent)}%`;
}

const dcMotor = {
  title: "DC motor",
  kind: "dc-motor",
  category: "Motors",
  status: "simulated",
  idPrefix: "motor",
  description: "A small brushed DC motor with a wheel on its shaft. It turns forward (clockwise here) while its + terminal is at the higher voltage, in reverse while − is, and its speed follows the average voltage between them: 100% at 5 V. Wire it to the outputs of a motor driver: a GPIO pin gives far too little current. The wheel is drawn turning slowly, once a second at full speed, so that you can follow it.",
  size: { width: 12 * G, height: 13 * G },
  defaultAttrs: {},
  pins: [
    { name: "POS", x: 4 * G, y: 13 * G, label: "+ (the terminal with the red dot)" },
    { name: "NEG", x: 8 * G, y: 13 * G, label: "− (the other terminal)" },
  ],
  render() {
    const [cx, cy] = [6 * G, 4.9 * G];
    const spokes = [0, 120, 240].map((angle, index) =>
      `<path d="M0 ${-0.9 * G} V${-2.75 * G}" transform="rotate(${angle})" class="motor-spoke${index ? "" : " mark"}" />`).join("");
    const terminals = [["POS", "red", "+"], ["NEG", "black", "−"]].map(([name, tone, sign]) => {
      const { x, y } = dcMotor.pins.find((pin) => pin.name === name);
      return `<path d="M${x} ${10.7 * G} V${y}" class="motor-wire ${tone}" />` +
        `<circle cx="${x}" cy="${y}" r="${0.32 * G}" class="pot-pad" /><circle cx="${x}" cy="${y}" r="${0.12 * G}" class="pot-pad-hole" />` +
        `<text x="${x + (name === "POS" ? -0.85 : 0.85) * G}" y="${12.35 * G}" class="motor-sign">${sign}</text>`;
    }).join("");
    // The arrow over the wheel: clockwise, mirrored for reverse.
    const arrow = `<path d="M${-2.6 * G} ${-2.75 * G} A${3.8 * G} ${3.8 * G} 0 0 1 ${2.6 * G} ${-2.75 * G}" class="motor-arc" />` +
      `<path d="M${3.35 * G} ${-1.9 * G} L${1.95 * G} ${-2.55 * G} L${3.0 * G} ${-3.5 * G} Z" class="motor-head" />`;
    return `
      <g class="part-motor" role="img" data-direction="idle" data-percent="0">
        ${terminals}
        <rect x="${2.6 * G}" y="${8.6 * G}" width="${6.8 * G}" height="${2.4 * G}" rx="2" class="motor-cap" />
        <circle cx="${3.4 * G}" cy="${10.35 * G}" r="${0.28 * G}" class="motor-dot" />
        <text x="${cx + 0.35 * G}" y="${10.55 * G}" class="motor-name">DC MOTOR</text>
        <circle cx="${cx}" cy="${cy}" r="${4.7 * G}" class="motor-can" />
        <circle cx="${cx}" cy="${cy}" r="${4.25 * G}" class="motor-face" />
        <g class="motor-arrow" transform="translate(${cx} ${cy})"><g class="motor-arrow-turn">${arrow}</g></g>
        <g transform="translate(${cx} ${cy})">
          <g class="motor-wheel">
            <circle r="${3.0 * G}" class="motor-tire" /><circle r="${2.55 * G}" class="motor-rim" />
            ${spokes}
            <circle r="${0.95 * G}" class="motor-hub" /><circle r="${0.32 * G}" class="motor-shaft" />
          </g>
        </g>
        <text x="${cx}" y="${-0.35 * G}" class="part-value motor-value"></text>
      </g>`;
  },
  /** `state.motion`: { percent, angle } (motor.js), or null while no simulation runs. Only what turns is touched: the drawing stays. */
  update(body, part, state = {}) {
    const motion = state.motion ?? null;
    const group = body.querySelector(".part-motor");
    const direction = !motion ? "idle" : motion.percent > 0 ? "forward" : motion.percent < 0 ? "reverse" : "stopped";
    const text = motorText(motion);
    if (group.dataset.direction !== direction || body.querySelector(".motor-value").textContent !== text) {
      group.dataset.direction = direction;
      group.dataset.percent = String(motion?.percent ?? 0);
      group.setAttribute("aria-label", `Motor ${part.id}: ${text || "not running"}`);
      body.querySelector(".motor-value").textContent = text;
      body.querySelector(".motor-arrow-turn").setAttribute("transform", direction === "reverse" ? "scale(-1 1)" : "scale(1 1)");
    }
    body.querySelector(".motor-wheel").setAttribute("transform", `rotate(${(motion?.angle ?? 0).toFixed(1)})`);
  },
};

/*
 * The SG90 micro servo, with the wires of its data sheet: orange = PWM, red = Vcc, brown = Ground. Seen from above, as
 * that sheet draws it: a blue case with a tab at each end and the shaft near one of them. The scale round the arm is this
 * library's own, as is the drawing.
 */
const HORN = Object.freeze({ x: 7 * G, y: 6.5 * G, scale: 5.2 * G });
/** The arm is drawn pointing up, which is 90°: 0° is to the left of it and 180° to the right. */
const hornTurn = (degrees) => `rotate(${(degrees - 90).toFixed(1)})`;

const sg90 = {
  title: "Servo motor (SG90)",
  kind: "servo",
  category: "Motors",
  status: "simulated",
  idPrefix: "servo",
  description: "A small hobby servo. Its arm turns to the angle that the pulse on its PWM wire sets: 1 ms is 0°, 1.5 ms is 90° (the middle) and 2 ms is 180°, with a pulse every 20 ms (50 Hz). Wire PWM (orange) to the pin that gives the pulses, VCC (red) to 5V and GND (brown) to GND.",
  size: { width: 14 * G, height: 16 * G },
  defaultAttrs: {},
  // Twice the real pin spacing: the names can be read and the pins clicked.
  pins: [
    { name: "PWM", x: 5 * G, y: 16 * G, use: "signal", label: "PWM (orange: the pulse that sets the angle)" },
    { name: "VCC", x: 7 * G, y: 16 * G, use: "power", label: "VCC (red: to 5V)" },
    { name: "GND", x: 9 * G, y: 16 * G, use: "ground", label: "GND (brown: to GND)" },
  ],
  /** The data sheet: 4.8 V (about 5 V). The maker allows up to 6 V. */
  supply: Object.freeze({ minVolts: 4.8, maxVolts: 6 }),
  render() {
    const { x, y, scale } = HORN;
    const at = (degrees, r) => `${(x - r * Math.cos((degrees * Math.PI) / 180)).toFixed(2)} ${(y - r * Math.sin((degrees * Math.PI) / 180)).toFixed(2)}`;
    const ticks = [0, 45, 90, 135, 180].map((degrees) => `M${at(degrees, scale - 0.3 * G)} L${at(degrees, scale + 0.3 * G)}`).join(" ");
    const wires = sg90.pins.map((pin, index) => {
      const from = x + (index - 1) * 0.5 * G;
      return `<path d="M${from} ${12.9 * G} V${13.3 * G} C${from} ${13.9 * G} ${pin.x} ${13.6 * G} ${pin.x} ${14.3 * G} V${pin.y}" class="servo-wire servo-${pin.use}" />`;
    }).join("");
    const terminals = sg90.pins.map((pin) =>
      `<circle cx="${pin.x}" cy="${pin.y}" r="${0.45 * G}" class="pot-pad" /><circle cx="${pin.x}" cy="${pin.y}" r="${0.17 * G}" class="pot-pad-hole" />` +
      `<text x="${pin.x}" y="${15.13 * G}" class="servo-pin">${pin.name}</text>`).join("");
    const tab = (top) => `<rect x="${4.65 * G}" y="${top * G}" width="${4.7 * G}" height="${1.9 * G}" rx="2" class="servo-tab" />`;
    return `
      <g class="part-servo" role="img" data-mode="idle" data-angle="0">
        <path d="M${at(0, scale)} A${scale} ${scale} 0 0 1 ${at(180, scale)}" class="servo-scale" /><path d="${ticks}" class="servo-scale" />
        <text x="${x - scale}" y="${y + 1.25 * G}" class="servo-degrees">0°</text>
        <text x="${x}" y="${0.85 * G}" class="servo-degrees">90°</text>
        <text x="${x + scale}" y="${y + 1.25 * G}" class="servo-degrees">180°</text>
        ${wires}
        ${tab(2.35)}${tab(11.25)}
        <circle cx="${x}" cy="${3.2 * G}" r="${0.4 * G}" class="servo-hole" /><circle cx="${x}" cy="${12.25 * G}" r="${0.4 * G}" class="servo-hole" />
        <rect x="${4.65 * G}" y="${4.15 * G}" width="${4.7 * G}" height="${7.2 * G}" rx="2.4" class="servo-case" />
        <circle cx="${x}" cy="${8.75 * G}" r="${1.05 * G}" class="servo-dome" />
        <circle cx="${x}" cy="${y}" r="${2.1 * G}" class="servo-dome" />
        <text x="${x}" y="${10.85 * G}" class="servo-name">SG90</text>
        <rect x="${3.85 * G}" y="${14.2 * G}" width="${6.3 * G}" height="${1.35 * G}" rx="1.6" class="servo-plug" />
        ${terminals}
        <g transform="translate(${x} ${y})">
          <g class="servo-arm" transform="${hornTurn(0)}">
            <path d="M${-0.95 * G} 0 L${-0.45 * G} ${-4.1 * G} A${0.45 * G} ${0.45 * G} 0 0 1 ${0.45 * G} ${-4.1 * G} L${0.95 * G} 0 A${0.95 * G} ${0.95 * G} 0 0 1 ${-0.95 * G} 0 Z" class="servo-horn" />
            ${[1.7, 2.5, 3.3, 4.1].map((r) => `<circle cy="${-r * G}" r="${0.15 * G}" class="servo-hole" />`).join("")}
            <circle r="${0.5 * G}" class="servo-screw" /><path d="M${-0.28 * G} 0 H${0.28 * G} M0 ${-0.28 * G} V${0.28 * G}" class="servo-slot" />
          </g>
        </g>
        <text x="${x}" y="${-0.35 * G}" class="part-value servo-value"></text>
      </g>`;
  },
  /** `state.servo`: { mode, text } (describeServo()) and `angle`; null while no simulation runs. Only the arm and the text are touched. */
  update(body, part, state = {}) {
    const { mode = "idle", text = "", angle = 0 } = state.servo ?? {};
    const group = body.querySelector(".part-servo");
    const value = body.querySelector(".servo-value");
    if (group.dataset.mode !== mode || value.textContent !== text) {
      group.dataset.mode = mode;
      group.setAttribute("aria-label", `Servo ${part.id}: ${text || "not running"}`);
      value.textContent = text;
    }
    group.dataset.angle = String(Math.round(angle));
    body.querySelector(".servo-arm").setAttribute("transform", hornTurn(angle));
  },
};

const LCD_PINS = ["VSS", "VDD", "V0", "RS", "RW", "E", "D0", "D1", "D2", "D3", "D4", "D5", "D6", "D7", "A", "K"];

const LCD_PIN_LABELS = {
  VSS: "VSS (GND)", VDD: "VDD (+5 V)", V0: "V0 (contrast)", RS: "RS (register select)", RW: "RW (read/write)",
  E: "E (enable)", A: "A (backlight +)", K: "K (backlight −)",
};

function lcdCell(cell, x, y, cgram, lit) {
  const width = 1.35 * G;
  const height = 2.2 * G;
  if (cell.custom !== null) {
    // Custom character: draw the firmware's CGRAM bitmap as 5x8 dots.
    const dots = [];
    const pitchX = width / 5;
    const pitchY = height / 8;
    cgram[cell.custom].forEach((row, r) => {
      for (let c = 0; c < 5; c++) {
        if (row & (1 << (4 - c))) {
          dots.push(`<rect x="${(x + c * pitchX + 0.2).toFixed(2)}" y="${(y + r * pitchY + 0.2).toFixed(2)}" width="${(pitchX - 0.4).toFixed(2)}" height="${(pitchY - 0.4).toFixed(2)}" class="lcd-dot" />`);
        }
      }
    });
    return dots.join("");
  }
  if (!cell.char || cell.char === " ") {
    return "";
  }
  return `<text x="${(x + width / 2).toFixed(2)}" y="${(y + height * 0.78).toFixed(2)}" class="lcd-char${lit ? " lit" : ""}">${escapeXml(cell.char)}</text>`;
}

const lcd1602 = {
  title: "LCD1602 (HD44780)",
  kind: "lcd1602",
  category: "Displays",
  status: "simulated",
  idPrefix: "lcd",
  description: "HD44780 controller driven by the firmware's GPIO writes (4- or 8-bit). Wire VDD/VSS, RS, E, D4–D7, and RW to GND (D-024).",
  size: { width: 34 * G, height: 14 * G },
  defaultAttrs: {},
  pins: LCD_PINS.map((name, index) => ({ name, x: (2 + index) * G, y: 0, label: LCD_PIN_LABELS[name] ?? name })),
  /**
   * `state.lcd`: the controller's snapshot (null when nothing runs).
   * `state.contrast`: how dark the characters are, 0 (invisible) to 1, from the
   * voltage on V0 (lcd.js lcdContrast); full when V0 is not on a knob.
   */
  render(part, state = {}) {
    const lcd = state.lcd ?? null;
    const labels = LCD_PINS.map((name, index) =>
      `<text x="${(2 + index) * G}" y="${1.45 * G}" class="pin-silk">${name}</text>`).join("");
    // The module's header holes: where its wires connect (as wide as the smallest click target, canvas.js).
    const pads = lcd1602.pins.map(({ x, y }) =>
      `<circle cx="${x}" cy="${y}" r="${0.32 * G}" class="lcd-pad" /><circle cx="${x}" cy="${y}" r="${0.12 * G}" class="lcd-pad-hole" />`).join("");
    const contrast = Number.isFinite(state.contrast) ? Math.min(1, Math.max(0, state.contrast)) : 1;
    return lcdModule(lcd, contrast, `${pads}
        ${labels}`);
  },
};

/**
 * The LCD module both LCD parts draw, 34 × 14 grid steps: its board with what the
 * part prints on it (`print`), and the screen with the controller's 2 × 16 cells.
 */
function lcdModule(lcd, contrast, print) {
  const cells = [];
  const ink = []; // characters and cursor: they fade together as the contrast drops
  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < 16; col++) {
      const x = (4.2 + col * 1.6) * G;
      const y = (5.2 + row * 2.6) * G;
      cells.push(`<rect x="${x}" y="${y}" width="${1.35 * G}" height="${2.2 * G}" rx="0.6" class="lcd-cell" />`);
      if (lcd?.powered && lcd.boxes && row === 0) {
        ink.push(`<rect x="${x}" y="${y}" width="${1.35 * G}" height="${2.2 * G}" class="lcd-box" />`);
      } else if (lcd?.powered) {
        ink.push(lcdCell(lcd.cells[row][col], x, y, lcd.cgram, lcd.backlight));
        const cursor = lcd.cursor;
        if (cursor && cursor.row === row && cursor.column === col) {
          if (cursor.blink) {
            ink.push(`<rect x="${x}" y="${y}" width="${1.35 * G}" height="${2.2 * G}" class="lcd-blink" />`);
          }
          if (cursor.underline) {
            ink.push(`<rect x="${x}" y="${y + 2.0 * G}" width="${1.35 * G}" height="${0.2 * G}" class="lcd-underline" />`);
          }
        }
      }
    }
  }
  const shown = Math.round(contrast * 100) / 100;
  const screenClass = !lcd ? "" : !lcd.powered ? " off" : lcd.backlight ? " backlit" : "";
  const label = !lcd?.powered ? "LCD: no simulated content"
    : lcd.boxes ? "LCD: solid boxes on line 1 (powered, not started)" : `LCD: "${lcd.rows[0].trimEnd()}" / "${lcd.rows[1].trimEnd()}"`;
  return `
      <g class="part-lcd" role="img" aria-label="${escapeXml(label)}" data-contrast="${shown}"
         data-row0="${escapeXml(lcd?.powered ? lcd.rows[0] : "")}" data-row1="${escapeXml(lcd?.powered ? lcd.rows[1] : "")}">
        <rect x="0" y="0" width="${34 * G}" height="${14 * G}" rx="4" fill="#1d6b3a" stroke="#0f3f22" stroke-width="1" />
        ${print}
        <rect x="${2.6 * G}" y="${3.4 * G}" width="${28.8 * G}" height="${9.2 * G}" rx="3" fill="#20262c" />
        <rect x="${3.4 * G}" y="${4.4 * G}" width="${27.2 * G}" height="${7.2 * G}" rx="2" class="lcd-screen${screenClass}" />
        ${cells.join("")}
        <g class="lcd-ink"${shown < 1 ? ` opacity="${shown}"` : ""}>${ink.join("")}</g>
      </g>`;
}

const I2C_LCD_PIN_LABELS = { GND: "GND", VCC: "VCC (5 V)", SDA: "SDA (I²C data)", SCL: "SCL (I²C clock)" };

const lcd1602I2c = {
  title: "LCD1602 with I²C backpack",
  kind: "lcd1602-i2c",
  category: "Displays",
  status: "simulated",
  /** Listed only where the simulator has I2C0 (the browser edition; /api/health "i2c"). */
  needs: "i2c",
  idPrefix: "lcd",
  description: "The 16×2 LCD behind a PCF8574 backpack: two signal wires instead of six. Wire GND to GND, VCC to 5V, SDA to PB3 and SCL to PB2 (I2C0). The backpack has its own pull-up resistors, and its contrast trimmer is taken as set.",
  size: { width: 38 * G, height: 14 * G },
  defaultAttrs: { address: "0x27" },
  // The backpack's header, in the order printed on it.
  pins: ["GND", "VCC", "SDA", "SCL"].map((name, index) => ({ name, x: 0, y: (5 + index) * G, label: I2C_LCD_PIN_LABELS[name] })),
  /** `state.lcd`: the module's snapshot (lcd.js I2cLcdSimulation), null when nothing runs. */
  render(part, state = {}) {
    const address = String(part.attrs?.address ?? lcd1602I2c.defaultAttrs.address);
    const header = lcd1602I2c.pins.map(({ name, y }) => `
          <line x1="0" y1="${y}" x2="${1.1 * G}" y2="${y}" class="lead" />
          <circle cx="0" cy="${y}" r="${0.25 * G}" class="lcd-pad" />
          <rect x="${0.75 * G}" y="${y - 0.3 * G}" width="${0.6 * G}" height="${0.6 * G}" rx="0.8" class="i2c-header" />
          <text x="${1.7 * G}" y="${y + 2.5}" class="pin-silk left i2c-pin">${name}</text>`).join("");
    // The LCD's own 16 pins, soldered to the backpack behind it: joints to look at, not to wire.
    const joints = LCD_PINS.map((_, index) => `<circle cx="${(2 + index) * G}" cy="${0.85 * G}" r="${0.22 * G}" class="i2c-joint" />`).join("");
    const chip = Number.parseInt(address, 16) >= 0x38 ? "PCF8574A" : "PCF8574";
    return `
      <g class="part-i2c-lcd" data-address="${escapeXml(address)}">
        <rect x="${0.5 * G}" y="${4 * G}" width="${4.4 * G}" height="${5 * G}" rx="1.5" class="i2c-backpack" />${header}
        <g transform="translate(${4 * G} 0)">${lcdModule(state.lcd ?? null, 1, `${joints}
        <text x="${2.6 * G}" y="${2.55 * G}" class="i2c-print">I²C backpack ${chip}</text>
        <text x="${31.4 * G}" y="${2.55 * G}" class="i2c-print i2c-address">address ${escapeXml(address)}</text>`)}
        </g>
      </g>`;
  },
};

/*
 * Half-size breadboard: 30 columns. In each column the holes a–e are one
 * strip and f–j another; each of the four power rails (25 holes in groups of
 * five) is one strip along its length. A part whose pins sit on holes is
 * plugged in (netlist.js pluggedPins): the hole's strip joins that pin's net.
 * Hole pins are named like the printing on a real board: "a1" … "j30", and
 * "TP2" / "TN2" (top + / − rail) and "BP2" / "BN2" (bottom) by column.
 */
const BREADBOARD_COLUMNS = 30;
const BREADBOARD_ROWS = Object.freeze({ a: 4, b: 5, c: 6, d: 7, e: 8, f: 10, g: 11, h: 12, i: 13, j: 14 });
/** Each rail's holes (y) and its printed line, on the side away from the other rail of the pair (lineY). */
const BREADBOARD_RAILS = Object.freeze({
  TP: { y: 1, lineY: 0.45, sign: "+", side: "top" },
  TN: { y: 2, lineY: 2.55, sign: "−", side: "top" },
  BN: { y: 16, lineY: 15.45, sign: "−", side: "bottom" },
  BP: { y: 17, lineY: 17.55, sign: "+", side: "bottom" },
});
/** Rail holes come in five groups of five, under columns 2–6, 8–12, 14–18, 20–24, and 26–30. */
const RAIL_COLUMNS = Object.freeze(Array.from({ length: BREADBOARD_COLUMNS }, (_, i) => i + 1).filter((c) => c % 6 !== 1));
const columns = Array.from({ length: BREADBOARD_COLUMNS }, (_, i) => i + 1);

const breadboard = {
  title: "Breadboard (half size)",
  kind: "breadboard",
  category: "Prototyping",
  status: "simulated",
  idPrefix: "bb",
  description: "30 columns: holes a–e of a column are connected, and so are f–j; each power rail is connected along its length. Pins placed on holes are plugged in.",
  size: { width: (BREADBOARD_COLUMNS + 1) * G, height: 18 * G },
  defaultAttrs: {},
  pins: [
    ...Object.entries(BREADBOARD_ROWS).flatMap(([row, y]) => columns.map((column) => ({
      name: `${row}${column}`, x: column * G, y: y * G, label: `hole ${row}${column} (column ${column}, ${y < 9 ? "a–e" : "f–j"} connected)`,
    }))),
    ...Object.entries(BREADBOARD_RAILS).flatMap(([rail, { y, sign, side }]) => RAIL_COLUMNS.map((column) => ({
      name: `${rail}${column}`, x: column * G, y: y * G, label: `${sign} rail, ${side} (column ${column}; the whole rail is connected)`,
    }))),
  ],
  links() {
    const links = [];
    const chain = (names) => names.slice(1).forEach((name, i) => links.push({ a: names[i], b: name }));
    for (const column of columns) {
      chain(["a", "b", "c", "d", "e"].map((row) => `${row}${column}`));
      chain(["f", "g", "h", "i", "j"].map((row) => `${row}${column}`));
    }
    for (const rail of Object.keys(BREADBOARD_RAILS)) {
      chain(RAIL_COLUMNS.map((column) => `${rail}${column}`));
    }
    return links;
  },
  /** Nothing on a breadboard changes while a simulation runs: a state refresh keeps its drawing (400 holes). */
  update() {},
  render() {
    const width = (BREADBOARD_COLUMNS + 1) * G;
    const hole = (x, y) => `<rect x="${(x - 0.18 * G).toFixed(2)}" y="${(y - 0.18 * G).toFixed(2)}" width="${(0.36 * G).toFixed(2)}" height="${(0.36 * G).toFixed(2)}" rx="0.6" class="bb-hole" />`;
    const holes = breadboard.pins.map(({ x, y }) => hole(x, y)).join("");
    const rails = Object.values(BREADBOARD_RAILS).map(({ y, lineY, sign }) => {
      const tone = sign === "+" ? "plus" : "minus";
      return `<line x1="${1.4 * G}" y1="${(lineY * G).toFixed(2)}" x2="${(width - 0.6 * G).toFixed(2)}" y2="${(lineY * G).toFixed(2)}" class="bb-rail ${tone}" />` +
        `<text x="${0.5 * G}" y="${(y * G + 0.3 * G).toFixed(2)}" class="bb-sign ${tone}">${sign}</text>`;
    }).join("");
    const rowLabels = Object.entries(BREADBOARD_ROWS).map(([row, y]) =>
      `<text x="${0.5 * G}" y="${(y * G + 0.3 * G).toFixed(2)}" class="bb-label">${row}</text>`).join("");
    const columnLabels = [1, 5, 10, 15, 20, 25, 30].map((column) =>
      `<text x="${column * G}" y="${3.35 * G}" class="bb-label">${column}</text><text x="${column * G}" y="${15.05 * G}" class="bb-label">${column}</text>`).join("");
    return `
      <g class="part-breadboard">
        <rect x="0" y="0" width="${width}" height="${18 * G}" rx="3" class="bb-body" />
        <rect x="${0.6 * G}" y="${8.7 * G}" width="${width - 1.2 * G}" height="${0.6 * G}" rx="1" class="bb-channel" />
        ${rails}${rowLabels}${columnLabels}${holes}
      </g>`;
  },
};

const logicAnalyzer = {
  title: "Logic analyzer (8 ch)",
  kind: "logic-analyzer",
  category: "Instruments",
  status: "simulated",
  idPrefix: "la",
  description: "Records when each wired channel is HIGH and LOW, in the simulator's own time. The signals are in the Analyzer tab of the output panel.",
  size: { width: 12 * G, height: 10 * G },
  defaultAttrs: {},
  pins: [...Array.from({ length: 8 }, (_, i) => ({ name: `D${i}`, x: 0, y: (1 + i) * G })), { name: "GND", x: 0, y: 9 * G }],
  render() {
    const labels = [...Array.from({ length: 8 }, (_, i) => `D${i}`), "GND"]
      .map((name, i) => `<text x="${1.1 * G}" y="${(1 + i) * G + 3}" class="pin-silk left">${name}</text>`).join("");
    return `
      <g class="part-logic">
        <rect x="${0.4 * G}" y="0" width="${11.6 * G}" height="${10 * G}" rx="4" fill="#2c3440" stroke="#151a21" stroke-width="1" />
        ${labels}
        <text x="${7.6 * G}" y="${5.3 * G}" class="part-title">LOGIC</text>
      </g>`;
  },
};

/*
 * A passive piezo buzzer with two pins, − and +, as in Wokwi ("Buzzer") and Tinkercad ("Piezo").
 * The part is TDK's PS1240P02BT: a piezo without an oscillator circuit, 12.2 mm wide, with two
 * leads 5 mm apart, rated with a 3 V square wave. Its data sheet gives the leads no polarity,
 * and here it sounds either way round too. The drawing is this library's own.
 */
const DISC = Object.freeze({ x: 4 * G, y: 3.75 * G, r: 2.75 * G });

const buzzer = {
  title: "Buzzer (passive piezo)",
  kind: "buzzer",
  category: "Outputs",
  status: "simulated",
  idPrefix: "buz",
  description: "A passive piezo buzzer, heard on this computer. It plays the frequency of its signal: a pin that switches HIGH and LOW 440 times a second gives 440 Hz, and a steady HIGH is silent. Wire + to a GPIO pin and − to GND.",
  size: { width: 8 * G, height: 9 * G },
  defaultAttrs: {},
  // Two holes apart, as the real leads are.
  pins: [
    { name: "-", x: 3 * G, y: 9 * G, use: "ground", mark: "−", label: "− (to GND)" },
    { name: "+", x: 5 * G, y: 9 * G, use: "signal", mark: "+", label: "+ (signal, to a GPIO pin)" },
  ],
  interactive: true,
  render() {
    const terminals = buzzer.pins.map(({ x, y, use, mark }) =>
      `<path d="M${x} ${6 * G} V${y}" class="buzzer-lead" />` +
      `<circle cx="${x}" cy="${y}" r="${0.45 * G}" class="pot-pad" /><circle cx="${x}" cy="${y}" r="${0.17 * G}" class="pot-pad-hole" />` +
      `<text x="${x + Math.sign(x - DISC.x) * 1.15 * G}" y="${8.35 * G}" class="buzzer-pin buzzer-${use}">${mark}</text>`).join("");
    // Sound waves on both sides, shown while it sounds.
    const waves = [1, -1].map((side) => [3.55, 4.3, 5.05].map((r, index) => {
      const [dx, dy] = [side * r * Math.cos(0.42) * G, r * Math.sin(0.42) * G];
      return `<path d="M${(DISC.x + dx).toFixed(2)} ${(DISC.y - dy).toFixed(2)} A${(r * G).toFixed(2)} ${(r * G).toFixed(2)} 0 0 ${side > 0 ? 1 : 0} ${(DISC.x + dx).toFixed(2)} ${(DISC.y + dy).toFixed(2)}" class="buzzer-wave wave-${index + 1}" />`;
    }).join("")).join("");
    return `
      <g class="part-buzzer" data-sound="idle" data-hz="" data-off="false">
        <g class="buzzer-waves">${waves}</g>
        ${terminals}
        <circle cx="${DISC.x}" cy="${DISC.y}" r="${DISC.r}" class="buzzer-can" />
        <circle cx="${DISC.x}" cy="${DISC.y}" r="${DISC.r - 0.45 * G}" class="buzzer-face" />
        <circle cx="${DISC.x}" cy="${DISC.y}" r="${0.62 * G}" class="buzzer-hole" />
        <g class="buzzer-mute" data-input="MUTE" role="button" aria-label="Mute the buzzers on this computer">
          <title>Mute</title>
          <rect x="${6.05 * G}" y="0" width="${1.95 * G}" height="${1.85 * G}" rx="2.5" class="buzzer-button" />
          <g transform="translate(${6.23 * G} ${0.12 * G})">
            <path d="M2.6 6.1h2.3l3.3-2.7v9.2L4.9 9.9H2.6z" class="buzzer-speaker" />
            <path d="M10.3 6.1a2.9 2.9 0 0 1 0 3.8M12.2 4.4a5.4 5.4 0 0 1 0 7.2" class="buzzer-loud" />
            <path d="M10.2 6.2l3.6 3.6M13.8 6.2l-3.6 3.6" class="buzzer-off" />
          </g>
        </g>
        <text x="${4 * G}" y="${-0.55 * G}" class="part-value buzzer-value"></text>
      </g>`;
  },
  /** `state.sound`: what describeBuzzer() says, with `off` (muted, or a volume of 0); the library's tile has none. */
  update(body, part, state = {}) {
    const { mode = "idle", text = "", hz = null, off = false } = state.sound ?? {};
    const group = body.querySelector(".part-buzzer");
    const value = body.querySelector(".buzzer-value");
    if (group.dataset.sound === mode && value.textContent === text && group.dataset.off === String(off)) {
      return;
    }
    group.dataset.sound = mode;
    group.dataset.hz = mode === "tone" ? String(Math.round(hz)) : "";
    group.dataset.off = String(off);
    group.setAttribute("aria-label", `Buzzer ${part.id}: ${text}`);
    value.textContent = text;
    const mute = body.querySelector(".buzzer-mute");
    mute.setAttribute("aria-label", off ? "Unmute the buzzers on this computer" : "Mute the buzzers on this computer");
    mute.querySelector("title").textContent = off ? "Unmute" : "Mute";
  },
};

export const CATALOG = Object.freeze({
  [BOARD_PART.type]: BOARD_PART,
  led,
  resistor,
  pushbutton,
  potentiometer,
  joystick,
  "rotary-encoder": encoder,
  ldr: photoresistor,
  tmp36,
  "hc-sr04": distanceSensor,
  keypad,
  "seven-segment": sevenSegment,
  "seven-segment-4": fourDigitSegment,
  "led-matrix-8x8": ledMatrix,
  "rgb-led": rgbLed,
  buzzer,
  "dip-switch-8": dipSwitch,
  "dc-motor": dcMotor,
  l293d,
  servo: sg90,
  lcd1602,
  "lcd1602-i2c": lcd1602I2c,
  "logic-analyzer": logicAnalyzer,
  // Not in the library yet: it comes with the Lab 8 example circuit.
  breadboard,
});

/** Parts offered in the library panel, in display order. */
export const LIBRARY = Object.freeze(["led", "rgb-led", "buzzer", "resistor", "pushbutton", "potentiometer", "joystick", "rotary-encoder", "dip-switch-8", "keypad", "ldr", "tmp36", "hc-sr04", "lcd1602", "lcd1602-i2c", "seven-segment", "seven-segment-4", "led-matrix-8x8", "dc-motor", "l293d", "servo", "logic-analyzer"]);

/** Library groups, in display order; every library part declares one of them as its category. */
export const LIBRARY_CATEGORIES = Object.freeze(["Outputs", "Inputs", "Passive", "Displays", "Motors", "Instruments"]);

export function pinOf(type, name) {
  return CATALOG[type]?.pins.find((pin) => pin.name === name) ?? null;
}
