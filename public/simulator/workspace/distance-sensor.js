/*
 * The HC-SR04 ultrasonic distance sensor, from its data sheets (decision D-063):
 *
 *   - a HIGH pulse of at least 10 µs on Trig starts a measurement when it ends;
 *   - the sensor sends 8 cycles of 40 kHz (200 µs), then Echo goes HIGH;
 *   - Echo stays HIGH for the time that the sound travels: 58 µs for each cm of distance;
 *   - 2 cm to 400 cm; and 60 ms or more from one measurement to the next.
 *
 * With nothing in range, Echo is HIGH for 38 ms. The data sheets do not say this; it is the
 * figure that guides to the sensor commonly give, and real modules differ.
 *
 * The model itself is in the engine (offline/sonar.js), where Echo changes at the exact
 * virtual time. Pure module — no DOM access. describeDistanceSensor() puts into words what a sensor does.
 */

export const SONAR = Object.freeze({
  minCm: 2, maxCm: 400, defaultCm: 100,
  triggerNs: 10_000, burstNs: 200_000, nsPerCm: 58_000, nothingNs: 38_000_000, cycleNs: 60_000_000,
});

/** How long Echo is HIGH at a distance in cm; null: nothing in range. */
export const echoNs = (cm) => (cm === null ? SONAR.nothingNs : cm * SONAR.nsPerCm);

/** The distance that a part is set to, in cm, or null for nothing in range. */
export function distanceOf(part) {
  const cm = Number(part.attrs?.distance ?? SONAR.defaultCm);
  return part.attrs?.nothing === true ? null : Number.isFinite(cm) ? Math.min(SONAR.maxCm, Math.max(SONAR.minCm, cm)) : SONAR.defaultCm;
}

/** "100 cm", "nothing in range". */
export const formatDistance = (cm) => (cm === null ? "nothing in range" : `${cm} cm`);

/** "5.8 ms", "116 µs". */
export function formatSpan(ns) {
  return ns < 1_000_000 ? `${Number((ns / 1000).toPrecision(3))} µs` : `${Number((ns / 1_000_000).toPrecision(3))} ms`;
}

/** What is wrong at a pin of the sensor: [in a few words, why, what to do next]. */
function wireProblem({ pin, why, at }) {
  if (why === "swapped") {
    return ["VCC and GND swapped", "VCC is on GND, and GND is on a supply", "Swap the two wires: VCC to 5V, GND to GND."];
  }
  if (pin === "TRIG" || pin === "ECHO") {
    const does = pin === "TRIG" ? ["starts each measurement", "a GPIO pin that your code drives"] : ["gives the result", "a GPIO pin that your code reads"];
    return why === "supply" ? [`${pin} on ${at}`, `${pin}, which ${does[0]}, is on ${at}`, `Move the wire to ${does[1]}.`]
      : [`${pin} not wired`, `${pin}, which ${does[0]}, reaches no GPIO pin`, `Wire ${pin} to ${does[1]}.`];
  }
  const target = pin === "VCC" ? "5V" : "GND";
  switch (why) {
  case "open": return [`${pin} not wired`, `${pin} is not wired`, `Wire ${pin} to ${target}.`];
  case "supply": return [`${pin} on ${at}`, `${pin} is on ${at}${pin === "VCC" && at !== "GND" ? ", and the sensor works with 5 V" : ""}`, `Move the wire to ${target}.`];
  case "short": return ["short circuit", `${pin} is wired to two different voltages (short circuit)`, `Keep only the wire to ${target}.`];
  case "resistor": return [`${pin} behind a resistor`, `${pin} is behind a resistor`, `Wire ${pin} straight to ${target}.`];
  default: return [`${pin} on ${at}`, `${pin} is on ${at}, and a GPIO pin is not a supply`, `Move the wire to ${target}.`];
  }
}

/** A note about a trigger, or about how soon the next one came, is shown for this long after it (virtual time). */
const RECENT_NS = 500_000_000;

/**
 * What a sensor does and why, in words.
 *
 * @param cm   the distance it is set to, or null for nothing in range
 * @param now  null while no simulation runs, else { problem, reports, atNs }: `problem` from compileDistanceSensors(),
 *             `reports` the engine's last `distance-sensor` event of each result, `atNs` the virtual time
 * @returns {{ mode: "idle"|"wiring"|"waiting"|"short"|"measured", text: string, lines: string[] }}
 *   `text` is short, for the drawing; `lines` are for the inspector.
 */
export function describeDistanceSensor(cm, now) {
  const distance = formatDistance(cm);
  if (!now) {
    return { mode: "idle", text: distance, lines: [cm === null ? `With nothing in range, ECHO is HIGH for ${formatSpan(echoNs(null))}.` : `At ${distance}, ECHO is HIGH for ${formatSpan(echoNs(cm))}: 58 µs for each cm.`] };
  }
  if (now.problem) {
    const [text, why, next] = wireProblem(now.problem);
    return { mode: "wiring", text: `${distance} · ${text}`, lines: [`No measurement: ${why}.`, next] };
  }
  const { measured, short, early } = now.reports;
  const time = (report) => Number(report?.virtualTimeNs ?? -Infinity);
  const recent = (report) => now.atNs - time(report) < RECENT_NS;
  const tooShort = short && `The pulse on TRIG was ${formatSpan(short.pulseNs)}: the sensor needs at least 10 µs.`;
  if (short && time(short) > time(measured)) {
    return { mode: "short", text: `${distance} · pulse ${formatSpan(short.pulseNs)}`, lines: [`No measurement. ${tooShort}`] };
  }
  if (!measured) {
    return { mode: "waiting", text: distance, lines: ["No measurement yet: it starts with a HIGH pulse of at least 10 µs on TRIG."] };
  }
  const lines = [measured.cm === null
    ? `Last measurement: nothing in range, ECHO was HIGH for ${formatSpan(measured.echoNs)}.`
    : `Last measurement: ECHO was HIGH for ${formatSpan(measured.echoNs)}, and ${Math.round(measured.echoNs / 1000)} µs / 58 = ${measured.cm} cm.`];
  if (early && recent(early)) {
    lines.push("A pulse on TRIG came while it was still measuring, and was ignored.");
  }
  if (measured.everyNs !== null && measured.everyNs < SONAR.cycleNs && recent(measured)) {
    lines.push(`It measures every ${formatSpan(measured.everyNs)}. The data sheet asks for 60 ms or more, so that a late echo is not taken for the next one.`);
  }
  return { mode: "measured", text: `${distance} · ${formatSpan(measured.echoNs)}`, lines };
}
