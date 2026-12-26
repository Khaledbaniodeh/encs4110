/*
 * TM4C123 Simulator — offline edition: the HC-SR04 distance sensors of the circuit.
 *
 * Original project code. The sensor's times are in workspace/distance-sensor.js (decision D-063).
 * It is a model with a next event, as the timers are, so ECHO changes at its exact virtual time
 * however fast or slowly the page runs: the firmware measures the pulse that the distance gives.
 *
 * A measurement starts when a long enough pulse on TRIG ends. Until ECHO is LOW again the
 * sensor is busy, and another pulse is ignored. The distance counts as it is when the sound is sent.
 */
import { SONAR, echoNs } from "../workspace/distance-sensor.js";

/** The CPU counts whole instructions: a pulse this much shorter than 10 µs still counts as 10 µs. */
const ROUNDING_NS = 50;
/** The page hears of a result again after this long (virtual time), or at once when the measured pulse changed. */
const REPORT_EVERY_NS = 100_000_000;

export class DistanceSensor {
  /** `device`: { id, trig: ["PB5"], echo: ["PE4"], powered, cm }, `cm` null for nothing in range. */
  constructor(machine, device) {
    this.machine = machine;
    this.device = { ...device, powered: false };
    this.nextNs = Infinity;
    this.echo = null; // true: HIGH, false: LOW, null: not driven (no power)
    this.measuring = null; // { atNs, everyNs, cm }
    this.startedNs = null;
    this.trigHigh = false;
    this.roseNs = 0;
    this.told = new Map(); // result → { atNs, echoNs }
    this.follow(device);
  }

  /** The sensor's wires, power and distance are as `device` says from now on. */
  follow(device) {
    const { powered } = this.device;
    this.device = device;
    if (device.powered !== powered) {
      this.echo = device.powered ? false : null;
      this.measuring = null;
      this.nextNs = Infinity;
      this.trigHigh = false;
      this.startedNs = null;
    }
  }

  /** The pins on TRIG are at `high` from now on. */
  trigger(high) {
    if (!this.device.powered || high === this.trigHigh) {
      return;
    }
    this.trigHigh = high;
    const now = this.machine.eventNs();
    if (high) {
      this.roseNs = now;
      return;
    }
    const pulseNs = now - this.roseNs;
    if (pulseNs < SONAR.triggerNs - ROUNDING_NS) {
      this.tell("short", { pulseNs });
    } else if (this.measuring) {
      this.tell("early", { pulseNs });
    } else {
      this.measuring = { cm: this.device.cm, everyNs: this.startedNs === null ? null : now - this.startedNs };
      this.startedNs = now;
      this.nextNs = now + SONAR.burstNs;
      this.machine.reschedule();
    }
  }

  /** The end of the burst: ECHO goes HIGH. The end of the echo: it goes LOW. */
  fire() {
    const { cm, everyNs } = this.measuring;
    if (!this.echo) {
      this.echo = true;
      this.nextNs += echoNs(cm);
      this.machine.echoesChanged();
      return;
    }
    this.echo = false;
    this.nextNs = Infinity;
    this.measuring = null;
    this.tell("measured", { cm, echoNs: echoNs(cm), everyNs });
    this.machine.echoesChanged();
  }

  tell(result, fields) {
    const now = this.machine.eventNs();
    const last = this.told.get(result);
    if (last && now - last.atNs < REPORT_EVERY_NS && last.echoNs === fields.echoNs) {
      return;
    }
    this.told.set(result, { atNs: now, echoNs: fields.echoNs });
    this.machine.emit("distance-sensor", { partId: this.device.id, result, ...fields });
  }
}
