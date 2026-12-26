/*
 * TM4C123 Simulator — offline edition: the simulated TM4C123GH6PM.
 *
 * Original project code. A JavaScript port of the register models in
 * simulator/renode/peripherals (SYSCTL clock gating and clock tree, GPIO
 * ports A-F, general-purpose timers, ADC, quadrature encoder interfaces) and
 * of the core peripherals the Renode platform provides (NVIC, SysTick), with
 * the same register behavior and the same structured events
 * (docs/RUNTIME_EVENTS.md); and, only in this edition, UART0 with its serial
 * link to the terminal (uart.js), I2C0 as the master of the devices wired
 * to PB2 and PB3, and the circuit's distance sensors (sonar.js).
 * Memory map as in simulator/renode/platforms: 256 KB flash at 0, 32 KB SRAM
 * at 0x20000000, named placeholders for the peripherals that exist on the
 * silicon but are not modeled.
 *
 * Time: the program counts instructions; virtual time is that count at the
 * instruction rate of the system clock. Timers, SysTick and ADC conversions
 * are computed from virtual time and schedule an event for their next
 * timeout; the program stops at the next loop head after that count, and
 * the machine then fires the event and takes any pending interrupt.
 */
import { Adc } from "./adc.js";
import { FLASH_SIZE, RAM_BASE, RAM_SIZE } from "./cc/codegen.js";
import { CorePeripherals } from "./core.js";
import { QEI_PCTL, QEI_PINS, QuadratureEncoderInterface } from "./qei.js";
import { DistanceSensor } from "./sonar.js";
import { GeneralPurposeTimer } from "./timers.js";
import { SerialPort, Uart } from "./uart.js";

/** Same rate as the Renode model: about 1.5 clocks per instruction (TM4C123SystemControl.ApplyClockToCore). */
export const CLOCKS_PER_INSTRUCTION = 1.5;

export class CpuFault extends Error {
  constructor(message, details) {
    super(message);
    this.details = details;
  }
}

const hex = (v) => `0x${(Number(v) >>> 0).toString(16).toUpperCase().padStart(8, "0")}`;

// Peripherals that exist on the TM4C123GH6PM but are placeholders in the
// Renode platform (simulator/renode/platforms/tm4c123gh6pm.repl).
const PLACEHOLDERS = [
  [0x40000000, "WDT0"], [0x40001000, "WDT1"], [0x40008000, "SSI0"], [0x40009000, "SSI1"], [0x4000A000, "SSI2"],
  [0x4000B000, "SSI3"], [0x4000C000, "UART0"], [0x4000D000, "UART1"], [0x4000E000, "UART2"], [0x4000F000, "UART3"],
  [0x40010000, "UART4"], [0x40011000, "UART5"], [0x40012000, "UART6"], [0x40013000, "UART7"], [0x40020000, "I2C0"],
  [0x40021000, "I2C1"], [0x40022000, "I2C2"], [0x40023000, "I2C3"], [0x40028000, "PWM0"], [0x40029000, "PWM1"],
  [0x40036000, "WTIMER0"], [0x40037000, "WTIMER1"], [0x4003C000, "COMP"],
  [0x40040000, "CAN0"], [0x40041000, "CAN1"], [0x4004C000, "WTIMER2"], [0x4004D000, "WTIMER3"], [0x4004E000, "WTIMER4"],
  [0x4004F000, "WTIMER5"], [0x40050000, "USB0"], [0x40058000, "GPIOA_AHB"], [0x40059000, "GPIOB_AHB"],
  [0x4005A000, "GPIOC_AHB"], [0x4005B000, "GPIOD_AHB"], [0x4005C000, "GPIOE_AHB"], [0x4005D000, "GPIOF_AHB"],
  [0x400AF000, "EEPROM"], [0x400F9000, "SYSEXC"], [0x400FC000, "HIB"], [0x400FD000, "FLASHCTL"], [0x400FF000, "UDMA"],
];

export { PLACEHOLDERS };

/** Events that say which line of the program caused them (`file`, `line`): it uses hardware without a model. */
const LOCATED = new Set(["unsupported-feature", "unsupported-register-access", "unimplemented-peripheral-access"]);

/** Placeholders of the Renode platform that this edition models. */
const MODELED_HERE = new Set(["UART0", "I2C0"]);

export class Machine {
  /** `emit(event)` receives every structured event. */
  constructor(emit) {
    this.sink = emit;
    this.sequence = 0;
    this.program = null;
    this.timeBaseNs = 0; // virtual time at instruction count `countBase`
    this.countBase = 0;
    this.instructionsPerSecond = 16_000_000 / CLOCKS_PER_INSTRUCTION;
    this.flash = new DataView(new ArrayBuffer(FLASH_SIZE));
    this.ram = new DataView(new ArrayBuffer(RAM_SIZE));
    this.scratch = new DataView(new ArrayBuffer(8));
    this.reported = new Set();
    this.peeking = false; // a panel reads registers: no side effects, no faults
    this.timed = []; // models with a next event (`nextNs`, `fire()`)
    this.nextEventNs = Infinity;
    this.nextEventCount = Infinity;
    this.nextEventModel = null;
    this.firingNs = null;
    this.pinSetups = 0; // writes to the registers that hand a pin to a peripheral, on any port
    this.sliceEnd = 0; // instruction count at which the current run slice ends
    const machine = this;
    const masks = { primask: 0, basepri: 0, faultmask: 0 };
    this.cpu = {
      get primask() { return masks.primask; },
      set primask(v) { masks.primask = v & 1; machine.interruptsChanged(); },
      get basepri() { return masks.basepri; },
      set basepri(v) { masks.basepri = v & 0xE0; machine.interruptsChanged(); },
      get faultmask() { return masks.faultmask; },
      set faultmask(v) { masks.faultmask = v & 1; machine.interruptsChanged(); },
    };
    this.sysctl = new SystemControl(this);
    /** Pins joined through the external circuit (setPinLinks): pin index (port * 8 + pin) → the other pins of its group. */
    this.pinLinks = new Map();
    this.linkGroups = [];
    /** What the circuit has on the I2C bus (setI2cDevices). */
    this.i2cDevices = [];
    /** The circuit's distance sensors (setDistanceSensors). */
    this.distanceSensors = [];
    this.gpio = Array.from({ length: 6 }, (_, port) => new GpioPort(this, port));
    this.core = new CorePeripherals(this);
    this.timers = Array.from({ length: 6 }, (_, index) => new GeneralPurposeTimer(this, index));
    this.adc = [new Adc(this, 0), new Adc(this, 1)];
    this.qei = [new QuadratureEncoderInterface(this, 0), new QuadratureEncoderInterface(this, 1)];
    /** The serial link to the terminal; the session replaces it with its own, which outlives an MCU reset. */
    this.serialPort = new SerialPort();
    this.uart = new Uart(this);
    this.i2c = new I2cMaster(this);
    this.devices = [
      { base: 0x400FE000, size: 0x1000, device: this.sysctl },
      ...this.gpio.map((g, port) => ({ base: port < 4 ? 0x40004000 + 0x1000 * port : 0x40024000 + 0x1000 * (port - 4), size: 0x1000, device: g })),
      ...this.timers.map((t) => ({ base: t.base, size: 0x1000, device: t })),
      ...this.adc.map((a) => ({ base: a.base, size: 0x1000, device: a })),
      ...this.qei.map((q) => ({ base: q.base, size: 0x1000, device: q })),
      { base: this.uart.base, size: 0x1000, device: this.uart },
      { base: this.i2c.base, size: 0x1000, device: this.i2c },
      ...PLACEHOLDERS.filter(([, name]) => !MODELED_HERE.has(name)).map(([base, name]) => ({ base, size: 0x1000, device: new Placeholder(this, name, base, `${name} is not modeled yet; reads return 0 and writes are ignored`) })),
      { base: 0xE000E000, size: 0x1000, device: this.core },
    ];
    // Peripheral lookup by 4 KB page: 0x40000000-0x400FFFFF, and the core peripherals at 0xE000E000.
    this.pages = new Array(0x100).fill(null);
    for (const entry of this.devices) {
      if (entry.base < 0xE0000000) {
        this.pages[(entry.base - 0x40000000) >>> 12] = entry;
      }
    }
    this.corePage = this.devices.find((d) => d.base === 0xE000E000);
    this.memory = this.createMemory();
    this.ops = OPS;
  }

  // --- Time and events ----------------------------------------------------------

  /** Virtual time in nanoseconds at the current instruction. */
  nowNs() {
    const count = this.program ? this.program.count : this.countBase;
    return this.timeBaseNs + ((count - this.countBase) * 1e9) / this.instructionsPerSecond;
  }

  /** Instruction count at which virtual time reaches `ns`. */
  countAt(ns) {
    return this.countBase + ((ns - this.timeBaseNs) * this.instructionsPerSecond) / 1e9;
  }

  /** Advances time without the program (CPU halted or sleeping); returns the new count. */
  idleTo(ns) {
    const count = this.countAt(ns);
    if (this.program) {
      this.program.count = Math.max(this.program.count, count);
    }
    return count;
  }

  setClock(hz) {
    const now = this.nowNs();
    this.countBase = this.program ? this.program.count : this.countBase;
    this.timeBaseNs = now;
    // Renode takes whole MIPS (33 at 50 MHz, 11 at 16 MHz).
    this.instructionsPerSecond = Math.max(1, Math.round(hz / (CLOCKS_PER_INSTRUCTION * 1_000_000))) * 1_000_000;
    this.nextEventCount = this.nextEventNs === Infinity ? Infinity : this.countAt(this.nextEventNs);
    // SysTick and the timers count at the system clock (D-030).
    this.core?.systick.clockChanged();
    for (const timer of this.timers ?? []) {
      timer.clockChanged();
    }
    for (const qei of this.qei ?? []) {
      qei.clockChanged();
    }
    this.uart?.clockChanged(); // its baud rate follows the clock
    this.reschedule();
  }

  systemClockHz() {
    return this.sysctl.systemClockHz || 16_000_000;
  }

  // --- Scheduling and interrupts -----------------------------------------------

  /** A model's next event changed: find the earliest, and stop the program there. */
  reschedule() {
    if (this.firingNs !== null) {
      return; // advance() reschedules once the event is done
    }
    let next = Infinity;
    let due = null;
    for (const model of this.timed) {
      if (model.nextNs < next) {
        next = model.nextNs;
        due = model;
      }
    }
    this.nextEventNs = next;
    this.nextEventModel = due;
    this.nextEventCount = next === Infinity ? Infinity : this.countAt(next);
    this.updateLimit();
  }

  /** The program runs until the slice ends, the next event, or at once if an exception can be taken. */
  updateLimit() {
    if (!this.program || !this.core) {
      return;
    }
    if (this.core.pending.size !== 0 && this.core.takeable()) {
      this.program.limit = 0;
      return;
    }
    this.program.limit = Math.min(this.sliceEnd, this.nextEventCount);
  }

  /** Pending or enabled exceptions, or the CPU's masks, changed. */
  interruptsChanged() {
    if (this.program && this.core && this.core.pending.size !== 0 && this.core.takeable()) {
      this.program.limit = 0;
    }
  }

  /** Fires every event that is due at the current instruction count, in time order. */
  advance() {
    if (this.nextEventNs === Infinity || !this.program) {
      return;
    }
    const count = this.program.count;
    while (this.nextEventCount <= count) {
      const due = this.nextEventNs;
      const model = this.nextEventModel;
      this.firingNs = due;
      try {
        model.fire();
      } finally {
        this.firingNs = null;
      }
      this.reschedule();
      if (this.program.limit === 0) {
        break; // an interrupt is to be taken first
      }
    }
  }

  /** From the program at a loop head: fire due events; the exception to take now (0: none). */
  service() {
    this.advance();
    const exception = this.core.takeable();
    this.updateLimit();
    return exception;
  }

  /** The current run slice is used up (the program should yield to the page). */
  sliceDone() {
    return this.program.count >= this.sliceEnd;
  }

  /** The program runs until instruction count `count` (or longer, to its next loop head). */
  setSlice(count) {
    this.sliceEnd = count;
    this.updateLimit();
  }

  timerAdcTrigger() {
    for (const adc of this.adc) {
      adc.onTimerTrigger();
    }
  }

  /** The level a timer half gives its CCP pins may have changed (PWM mode). */
  timerOutputChanged(timer, half) {
    for (const [pin, [index, side]] of CCP_PINS) {
      if (index === timer && side === half) {
        this.gpio[pin >>> 3].timerOutputChanged(pin & 7);
      }
    }
  }

  /**
   * The CCP pins of a timer half that are handed to a peripheral (AFSEL = 1), but whose setup is not finished, so that they
   * do not carry its signal: [{ pinId, problem }]. Empty when another of its pins carries it.
   */
  timerPinProblems(timer, half) {
    const problems = [];
    for (const [pin, [index, side]] of CCP_PINS) {
      if (index === timer && side === half) {
        const problem = this.gpio[pin >>> 3].timerPinProblem(pin & 7);
        if (problem === "") {
          return [];
        }
        if (problem) {
          problems.push({ pinId: `P${"ABCDEF"[pin >>> 3]}${pin & 7}`, problem });
        }
      }
    }
    return problems;
  }

  /**
   * Reads a 32-bit word as the register and watch panels do: between steps,
   * without side effects (no FIFO pop, no COUNTFLAG clear, no fault).
   */
  peekWord(address) {
    const a = address >>> 0;
    if (((a - RAM_BASE) >>> 0) <= RAM_SIZE - 4) {
      return this.ram.getUint32(a - RAM_BASE, true);
    }
    if (a <= FLASH_SIZE - 4) {
      return this.flash.getUint32(a, true);
    }
    const page = (a - 0x40000000) >>> 12;
    const entry = page < 0x100 ? this.pages[page] : (a >>> 12) === 0xE000E ? this.corePage : null;
    if (!entry || entry.device instanceof Placeholder) {
      return 0;
    }
    this.peeking = true;
    try {
      return entry.device.read((a - entry.base) & ~3) >>> 0;
    } catch {
      return 0;
    } finally {
      this.peeking = false;
    }
  }

  emit(type, fields = {}) {
    if (this.peeking) {
      return;
    }
    const place = LOCATED.has(type) ? this.positions?.[this.place] : null;
    if (place) {
      fields = { ...fields, file: place.file, line: place.line };
    }
    this.sink({ type, sequence: ++this.sequence, virtualTimeNs: String(Math.round(this.firingNs ?? this.nowNs())), ...fields });
  }

  /**
   * Pins joined through the external circuit, as TM4C123GPIO.SetPinLinks: groups of
   * pin names ([["PE1", "PC5"]]), for example a row and a column pin joined by a
   * pressed keypad key. A pin that its own output does not drive reads what the
   * other pins of its group drive, at the same instant (no page round trip), so a
   * scanning loop reads the key it is scanning. Kept through an MCU reset.
   */
  setPinLinks(groups, { update = true } = {}) {
    const index = (name) => "ABCDEF".indexOf(name[1]) * 8 + Number(name[2]);
    this.linkGroups = groups.map((group) => [...group]);
    this.pinLinks = new Map();
    for (const group of groups) {
      const pins = group.map(index);
      for (const pin of pins) {
        this.pinLinks.set(pin, pins.filter((other) => other !== pin));
      }
    }
    if (update) {
      for (const port of this.gpio) {
        port.update();
      }
    }
  }

  /**
   * The devices wired to the I2C pins: [{ id, address, powered, scl, sda, maxHz, fault }],
   * `scl` and `sda` being the GPIOs each line reaches (["PB2"]), and `fault` why the
   * wiring keeps the lines from working ("lcd1's SDA is tied to GND"), if it does. A
   * device with power has pull-up resistors on both lines, so those pins read HIGH
   * while nothing drives them LOW. Kept through an MCU reset.
   */
  setI2cDevices(devices, { update = true } = {}) {
    this.i2cDevices = devices.map((device) => ({ ...device }));
    const pulled = new Set(this.i2cDevices.filter((device) => device.powered).flatMap((device) => [...device.scl, ...device.sda]));
    for (const port of this.gpio) {
      port.busPullUps = [0, 1, 2, 3, 4, 5, 6, 7].reduce((pins, pin) => (pulled.has(`${port.prefix}${pin}`) ? pins | (1 << pin) : pins), 0);
      if (update) {
        port.update();
      }
    }
  }

  /**
   * The distance sensors of the circuit: [{ id, trig, echo, powered, cm }], `trig` and `echo` being the GPIOs
   * that each pin reaches. A sensor that stays goes on with what it is doing.
   */
  setDistanceSensors(devices) {
    const before = new Map(this.distanceSensors.map((sensor) => [sensor.device.id, sensor]));
    this.connectSensors(devices.map((device) => {
      const sensor = before.get(device.id);
      sensor?.follow(device);
      return sensor ?? new DistanceSensor(this, device);
    }));
    this.reschedule();
    this.echoesChanged();
    this.trigChanged(); // a wire may have moved
  }

  /** Takes over the sensors of the machine before an MCU reset: they are outside the MCU, and go on. */
  keepDistanceSensors(sensors) {
    for (const sensor of sensors) {
      sensor.machine = this;
    }
    this.connectSensors(sensors);
    this.driveEchoes();
  }

  connectSensors(sensors) {
    this.timed = [...this.timed.filter((model) => !(model instanceof DistanceSensor)), ...sensors];
    this.distanceSensors = sensors;
    const trig = new Set(sensors.flatMap((sensor) => sensor.device.trig));
    for (const port of this.gpio) {
      port.trigPins = port.pinsOf(trig);
    }
  }

  /** Puts each sensor's ECHO on its pins; returns the ports where that changed something. */
  driveEchoes() {
    const at = (level) => new Set(this.distanceSensors.filter(({ echo }) => echo === level).flatMap(({ device }) => device.echo));
    const [high, low] = [at(true), at(false)];
    return this.gpio.filter((port) => {
      const before = [port.echoHigh, port.echoLow];
      [port.echoHigh, port.echoLow] = [port.pinsOf(high), port.pinsOf(low)];
      return before[0] !== port.echoHigh || before[1] !== port.echoLow;
    });
  }

  echoesChanged() {
    for (const port of this.driveEchoes()) {
      port.update();
    }
  }

  /** The level of a pin on a sensor's TRIG may have changed. */
  trigChanged() {
    for (const sensor of this.distanceSensors) {
      sensor.trigger(sensor.device.trig.some((name) => this.gpio["ABCDEF".indexOf(name[1])].levels[Number(name[2])] === LEVEL.high));
    }
  }

  /** The virtual time of the event being fired, else of the current instruction. */
  eventNs() {
    return this.firingNs ?? this.nowNs();
  }

  /** Called at the end of every run slice (Renode: the machine pauses after each step). */
  paused() {
    for (const port of this.gpio) {
      port.paused();
    }
    this.uart.paused();
  }

  /** Power-on (or reset) events, as the Renode models emit them while the platform loads (or resets). */
  powerOn(cause = "power-on") {
    this.sysctl.reset();
    for (const port of this.gpio) {
      port.powerOn(cause);
    }
    this.core.reset();
    for (const timer of this.timers) {
      timer.reset();
    }
    for (const adc of this.adc) {
      adc.reset();
    }
    for (const qei of this.qei) {
      qei.reset();
    }
    this.uart.reset();
    this.i2c.reset();
  }

  // --- Memory -------------------------------------------------------------------

  createMemory() {
    const { ram, flash, scratch } = this;
    // `at`: the place in the source (codegen.js), for a register the machine does not model.
    const io = (address, size, write, value, at) => this.io(address >>> 0, size, write, value, at);
    const inRam = (a, size) => ((a - RAM_BASE) >>> 0) <= RAM_SIZE - size;
    const inFlash = (a, size) => (a >>> 0) <= FLASH_SIZE - size;
    const r8 = (a, at) => (inRam(a, 1) ? ram.getUint8(a - RAM_BASE) : inFlash(a, 1) ? flash.getUint8(a) : io(a, 1, false, 0, at));
    const r16 = (a, at) => (inRam(a, 2) ? ram.getUint16(a - RAM_BASE, true) : inFlash(a, 2) ? flash.getUint16(a, true) : io(a, 2, false, 0, at));
    const r32 = (a, at) => (inRam(a, 4) ? ram.getUint32(a - RAM_BASE, true) : inFlash(a, 4) ? flash.getUint32(a, true) : io(a, 4, false, 0, at));
    const w8 = (a, v, at) => {
      if (inRam(a, 1)) {
        ram.setUint8(a - RAM_BASE, v);
      } else if (inFlash(a, 1)) {
        flash.setUint8(a, v);
      } else {
        io(a, 1, true, v & 0xFF, at);
      }
      return v;
    };
    const w16 = (a, v, at) => {
      if (inRam(a, 2)) {
        ram.setUint16(a - RAM_BASE, v, true);
      } else if (inFlash(a, 2)) {
        flash.setUint16(a, v, true);
      } else {
        io(a, 2, true, v & 0xFFFF, at);
      }
      return v;
    };
    const w32 = (a, v, at) => {
      if (inRam(a, 4)) {
        ram.setUint32(a - RAM_BASE, v, true);
      } else if (inFlash(a, 4)) {
        flash.setUint32(a, v, true);
      } else {
        io(a, 4, true, v >>> 0, at);
      }
      return v;
    };
    const r64 = (a, at) => (BigInt(r32(a + 4, at)) << 32n) | BigInt(r32(a, at));
    const w64 = (a, v, at) => {
      w32(a, Number(BigInt.asUintN(32, v)), at);
      w32(a + 4, Number(BigInt.asUintN(32, v >> 32n)), at);
      return v;
    };
    return {
      r8,
      rs8: (a, at) => (r8(a, at) << 24) >> 24,
      r16,
      rs16: (a, at) => (r16(a, at) << 16) >> 16,
      r32,
      rs32: (a, at) => r32(a, at) | 0,
      r64,
      rs64: (a, at) => BigInt.asIntN(64, r64(a, at)),
      rf32: (a, at) => {
        scratch.setUint32(0, r32(a, at), true);
        return scratch.getFloat32(0, true);
      },
      rf64: (a) => {
        scratch.setUint32(0, r32(a), true);
        scratch.setUint32(4, r32(a + 4), true);
        return scratch.getFloat64(0, true);
      },
      w8,
      w16,
      w32,
      w64,
      wf32: (a, v, at) => {
        scratch.setFloat32(0, v, true);
        w32(a, scratch.getUint32(0, true), at);
        return v;
      },
      wf64: (a, v) => {
        scratch.setFloat64(0, v, true);
        w32(a, scratch.getUint32(0, true));
        w32(a + 4, scratch.getUint32(4, true));
        return v;
      },
      copy: (dst, src, n) => {
        for (let k = 0; k < n; k++) {
          w8(dst + k, r8(src + k));
        }
      },
      fill: (dst, value, n) => {
        for (let k = 0; k < n; k++) {
          w8(dst + k, value);
        }
      },
    };
  }

  /** Peripheral access, with the byte/halfword-to-word translation the Renode models allow. */
  io(address, size, write, value, at = 0) {
    if (this.program && this.program.count >= this.program.limit) {
      this.advance(); // a register read or write sees every event due before it
    }
    this.place = at;
    const result = this.access(address, size, write, value);
    this.place = 0;
    return result;
  }

  access(address, size, write, value) {
    const page = (address - 0x40000000) >>> 12;
    const entry = page < 0x100 ? this.pages[page] : (address >>> 12) === 0xE000E ? this.corePage : null;
    if (!entry) {
      this.unmapped(address, write ? "write" : "read", value);
      return 0;
    }
    const offset = address - entry.base;
    const aligned = offset & ~3;
    const shift = (offset & 3) * 8;
    const mask = size === 4 ? 0xFFFFFFFF : size === 2 ? 0xFFFF : 0xFF;
    if (!write) {
      const word = entry.device.read(aligned);
      return size === 4 ? word >>> 0 : (word >>> shift) & mask;
    }
    if (size === 4) {
      entry.device.write(aligned, value >>> 0);
    } else {
      const word = entry.device.read(aligned);
      entry.device.write(aligned, ((word & ~(mask << shift)) | ((value & mask) << shift)) >>> 0);
    }
    return value;
  }

  unmapped(address, access, value) {
    const key = `${address}:${access}`;
    if (!this.reported.has(key)) {
      this.reported.add(key);
      this.emit("unimplemented-peripheral-access", {
        peripheral: "unmapped",
        address: hex(address),
        access,
        value: hex(value ?? 0),
        reason: `nothing is mapped at ${hex(address)}; reads return 0 and writes are ignored`,
      });
    }
  }

  // --- Faults -------------------------------------------------------------------

  busFault(peripheral, address, access, value, reason) {
    if (this.peeking) {
      throw new Error(reason);
    }
    this.emit("bus-fault", { peripheral, address: hex(address), access, value: hex(value ?? 0), reason });
    throw new CpuFault(reason, { exception: "HardFault", exceptionNumber: 3, cfsr: 0x00008200, hfsr: 0x40000000, bfar: address });
  }
}

/** Integer helpers with ARM semantics (UDIV/SDIV by zero give 0; shifts by register use the low byte). */
const OPS = Object.freeze({
  divs: (a, b) => (b === 0 ? 0 : a === -2147483648 && b === -1 ? a : (a / b) | 0),
  divu: (a, b) => (b === 0 ? 0 : Math.floor(a / b) >>> 0),
  rems: (a, b) => (b === 0 ? a : (a % b) | 0),
  remu: (a, b) => (b === 0 ? a : (a % b) >>> 0),
  shl: (a, b) => ((b & 255) >= 32 ? 0 : a << b),
  sar: (a, b) => ((b & 255) >= 32 ? a >> 31 : a >> b),
  shr: (a, b) => ((b & 255) >= 32 ? 0 : a >>> b),
  f2i: (v, bits, signed) => {
    if (Number.isNaN(v)) {
      return 0;
    }
    const min = signed ? -(2 ** (bits - 1)) : 0;
    const max = signed ? 2 ** (bits - 1) - 1 : 2 ** bits - 1;
    const n = Math.min(max, Math.max(min, Math.trunc(v)));
    return bits === 32 ? (signed ? n | 0 : n >>> 0) : n;
  },
  f2l: (v, signed) => {
    if (Number.isNaN(v)) {
      return 0n;
    }
    const min = signed ? -(2 ** 63) : 0;
    const max = signed ? 2 ** 63 - 1 : 2 ** 64 - 1;
    const n = BigInt(Math.min(max, Math.max(min, Math.trunc(v))));
    return signed ? BigInt.asIntN(64, n) : BigInt.asUintN(64, n);
  },
  div64: (a, b, signed) => (b === 0n ? 0n : signed ? BigInt.asIntN(64, a / b) : BigInt.asUintN(64, a / b)),
  rem64: (a, b, signed) => (b === 0n ? a : signed ? BigInt.asIntN(64, a % b) : BigInt.asUintN(64, a % b)),
  shl64: (a, b, signed) => (signed ? BigInt.asIntN(64, a << BigInt(b & 63)) : BigInt.asUintN(64, a << BigInt(b & 63))),
  shr64: (a, b) => a >> BigInt(b & 63),
});

class Placeholder {
  constructor(machine, name, base, reason) {
    this.machine = machine;
    this.name = name;
    this.base = base;
    this.reason = reason;
    this.reported = new Set();
  }

  read(offset) {
    this.report(offset, "read", 0);
    return 0;
  }

  write(offset, value) {
    this.report(offset, "write", value);
  }

  report(offset, access, value) {
    const key = offset * 2 + (access === "write" ? 1 : 0);
    if (this.reported.has(key)) {
      return;
    }
    this.reported.add(key);
    this.machine.emit("unimplemented-peripheral-access", {
      peripheral: this.name,
      address: hex(this.base + offset),
      offset: hex(offset),
      access,
      value: hex(value),
      reason: this.reason,
    });
  }
}

// --- SYSCTL (TM4C123SystemControl.cs) -------------------------------------------

const RCC_RESET = 0x078E3AD1;
const RCC2_RESET = 0x07C06810;
const RIS_PLL_LOCK = 1 << 6;
const RIS_MASK = 0x00000052;
const UNSUPPORTED_GATES = { 0x618: "UART", 0x61C: "SSI", 0x620: "I2C", 0x634: "CAN", 0x640: "PWM", 0x65C: "WTIMER" };
const XTAL_HZ = {
  0x06: 4_000_000, 0x07: 4_096_000, 0x08: 4_915_200, 0x09: 5_000_000, 0x0A: 5_120_000, 0x0B: 6_000_000, 0x0C: 6_144_000,
  0x0D: 7_372_800, 0x0E: 8_000_000, 0x0F: 8_192_000, 0x10: 10_000_000, 0x11: 12_000_000, 0x12: 12_288_000, 0x13: 13_560_000,
  0x14: 14_318_180, 0x15: 16_000_000, 0x16: 16_384_000, 0x17: 18_000_000, 0x18: 20_000_000, 0x19: 24_000_000, 0x1A: 25_000_000,
};

class SystemControl {
  constructor(machine) {
    this.machine = machine;
    this.systemClockHz = 0;
    this.systemClockSource = "PIOSC";
    this.reportedAccesses = new Set();
    this.reportedModules = new Set();
  }

  get gpioClocks() {
    return (this.rcgcgpio | this.rcgc2) & 0x3F;
  }

  get timerClocks() {
    return (this.rcgctimer | ((this.rcgc1 >>> 16) & 0xF)) & 0x3F;
  }

  get adcClocks() {
    return (this.rcgcadc | ((this.rcgc0 >>> 16) & 0x3)) & 0x3;
  }

  /** QEI0 and QEI1 (RCGCQEI), also in the legacy RCGC1 (bits 8 and 9). */
  get qeiClocks() {
    return (this.rcgcqei | (this.rcgc1 >>> 8)) & 0x3;
  }

  /** UART0 to UART7 (RCGCUART), and UART0 to UART2 in the legacy RCGC1 (bits 0-2). */
  get uartClocks() {
    return (this.rcgcuart | (this.rcgc1 & 0x7)) & 0xFF;
  }

  uartClockEnabled(index) {
    return (this.uartClocks & (1 << index)) !== 0;
  }

  /** I2C0 to I2C3 (RCGCI2C), and I2C0 and I2C1 in the legacy RCGC1 (bits 12 and 14). */
  get i2cClocks() {
    return (this.rcgci2c | ((this.rcgc1 >>> 12) & 1) | ((this.rcgc1 >>> 13) & 2)) & 0xF;
  }

  i2cClockEnabled(index) {
    return (this.i2cClocks & (1 << index)) !== 0;
  }

  get useRcc2() {
    return (this.rcc2 & 0x80000000) !== 0;
  }

  get pllPowered() {
    return this.useRcc2 ? (this.rcc2 & (1 << 13)) === 0 : (this.rcc & (1 << 13)) === 0;
  }

  gpioClockEnabled(port) {
    return (this.gpioClocks & (1 << port)) !== 0;
  }

  reset() {
    this.rcgcgpio = 0;
    this.rcgc2 = 0;
    this.rcgc1 = 0;
    this.rcgctimer = 0;
    this.rcgc0 = 0;
    this.rcgcadc = 0;
    this.rcgcuart = 0;
    this.rcgci2c = 0;
    this.rcgcqei = 0;
    this.srqei = 0;
    this.rcc = RCC_RESET;
    this.rcc2 = RCC2_RESET;
    this.ris = 0;
    this.imc = 0;
    this.reportedAccesses.clear();
    this.reportedModules.clear();
    this.systemClockHz = 0;
    for (const port of this.machine.gpio ?? []) {
      port.update();
    }
    this.updateSystemClock("reset");
  }

  read(offset) {
    switch (offset) {
    case 0x050: return this.ris;
    case 0x054: return this.imc;
    case 0x058: return this.ris & this.imc;
    case 0x060: return this.rcc;
    case 0x070: return this.rcc2;
    case 0x100: return this.rcgc0;
    case 0x104: return this.rcgc1;
    case 0x108: return this.rcgc2;
    case 0x168: return this.pllPowered ? 1 : 0;
    case 0x604: return this.rcgctimer;
    case 0x608: return this.rcgcgpio;
    case 0x618: return this.rcgcuart;
    case 0x620: return this.rcgci2c;
    case 0x638: return this.rcgcadc;
    case 0x544: return this.srqei;
    case 0x644: return this.rcgcqei;
    case 0xA04: return this.timerClocks;
    case 0xA08: return this.gpioClocks;
    case 0xA38: return this.adcClocks;
    case 0xA18: return this.uartClocks & 0x01; // only UART0 is modeled: the others never get ready
    case 0xA20: return this.i2cClocks & 0x01; // only I2C0 is modeled
    case 0xA44: return this.qeiClocks & ~this.srqei; // a module held in reset is not ready
    default:
      this.reportUnsupported(offset, "read", 0);
      return 0;
    }
  }

  write(offset, value) {
    const gpioBefore = this.gpioClocks;
    const timerBefore = this.timerClocks;
    const adcBefore = this.adcClocks;
    const uartBefore = this.uartClocks & 0x01;
    const i2cBefore = this.i2cClocks & 0x01;
    const qeiBefore = this.qeiClocks;
    switch (offset) {
    case 0x108: this.rcgc2 = value & 0x0001203F; break;
    case 0x104: this.rcgc1 = value; break;
    case 0x608: this.rcgcgpio = value & 0x3F; break;
    case 0x100: this.rcgc0 = value; break;
    case 0x638: this.rcgcadc = value & 0x3; break;
    case 0x604: this.rcgctimer = value & 0x3F; break;
    case 0x618:
      this.rcgcuart = value & 0xFF;
      this.reportUnsupportedModules(offset, value & ~0x01); // UART1-7
      break;
    case 0x620:
      this.rcgci2c = value & 0xF;
      this.reportUnsupportedModules(offset, value & ~0x01); // I2C1-3
      break;
    case 0x644: this.rcgcqei = value & 0x3; break;
    case 0x544:
      this.srqei = value & 0x3;
      for (const qei of this.machine.qei) {
        if (this.srqei & (1 << qei.index)) {
          qei.reset();
        }
      }
      return;
    case 0x054:
      this.imc = value & RIS_MASK;
      if (this.imc !== 0) {
        this.reportUnsupported(offset, "write", value, "the system-control interrupt is not modeled (IMC stored only)");
      }
      return;
    case 0x058:
      this.ris &= ~(value & RIS_MASK);
      return;
    case 0x060:
    case 0x070: {
      const wasPowered = this.pllPowered;
      if (offset === 0x060) {
        this.rcc = value;
      } else {
        this.rcc2 = value;
      }
      if (this.pllPowered) {
        this.ris |= RIS_PLL_LOCK; // the PLL locks at once (it was powered, or just got power)
      }
      void wasPowered;
      this.updateSystemClock("clock-register");
      return;
    }
    case 0x050:
    case 0x168:
    case 0xA08:
    case 0xA04:
    case 0xA18:
    case 0xA20:
    case 0xA38:
    case 0xA44:
      this.reportUnsupported(offset, "write", value, "register is read-only");
      return;
    default:
      this.reportUnsupported(offset, "write", value);
      this.reportUnsupportedModules(offset, value);
      return;
    }
    this.gateChanges(gpioBefore, this.gpioClocks, 6, (n) => `GPIO${"ABCDEF"[n]}`);
    this.gateChanges(timerBefore, this.timerClocks, 6, (n) => `TIMER${n}`);
    this.gateChanges(adcBefore, this.adcClocks, 2, (n) => `ADC${n}`);
    this.gateChanges(uartBefore, this.uartClocks & 0x01, 1, () => "UART0");
    this.gateChanges(i2cBefore, this.i2cClocks & 0x01, 1, () => "I2C0");
    this.gateChanges(qeiBefore, this.qeiClocks, 2, (n) => `QEI${n}`);
    if (qeiBefore !== this.qeiClocks) {
      for (const qei of this.machine.qei) {
        qei.runTimer(); // without its clock the velocity timer rests
      }
    }
    if (gpioBefore !== this.gpioClocks) {
      for (const port of this.machine.gpio) {
        port.update();
      }
    }
  }

  gateChanges(before, after, count, name) {
    for (let n = 0; n < count; n++) {
      const mask = 1 << n;
      if ((before & mask) !== (after & mask)) {
        this.machine.emit("clock-gate-changed", { peripheral: name(n), enabled: (after & mask) !== 0 });
      }
    }
  }

  reportUnsupportedModules(offset, value) {
    const family = UNSUPPORTED_GATES[offset];
    if (!family) {
      return;
    }
    for (let n = 0; n < 8; n++) {
      const module = `${family}${n}`;
      if ((value & (1 << n)) === 0 || this.reportedModules.has(module)) {
        continue;
      }
      this.reportedModules.add(module);
      this.machine.emit("unsupported-feature", {
        peripheral: module,
        feature: "module",
        detail: `${module} is not supported by the simulator yet. Its ready bit (PR${family}) stays 0, so a program that waits for it does not get any further.`,
      });
    }
  }

  reportUnsupported(offset, access, value, reason = "register not modeled") {
    const key = offset * 2 + (access === "write" ? 1 : 0);
    if (this.reportedAccesses.has(key)) {
      return;
    }
    this.reportedAccesses.add(key);
    this.machine.emit("unsupported-register-access", {
      peripheral: "SYSCTL",
      address: hex(0x400FE000 + offset),
      offset: hex(offset),
      access,
      value: hex(value),
      reason,
    });
  }

  updateSystemClock(cause) {
    const { hz, source, pll, divisor, warning } = this.computeSystemClock();
    if (warning) {
      this.machine.emit("clock-configuration-warning", { peripheral: "SYSCTL", detail: warning, rcc: hex(this.rcc), rcc2: hex(this.rcc2) });
    }
    if (hz === this.systemClockHz && source === this.systemClockSource) {
      return;
    }
    this.systemClockHz = hz;
    this.systemClockSource = source;
    this.machine.emit("system-clock-changed", { peripheral: "SYSCTL", hz, source, pll, divisor, cause });
    this.machine.setClock(hz);
  }

  /** Data-sheet RCC/RCC2 rules (SPMS376E 5.2.5), as in TM4C123SystemControl.ComputeSystemClock. */
  computeSystemClock() {
    const { rcc, rcc2, useRcc2 } = this;
    let warning = null;
    const mainOscHz = XTAL_HZ[(rcc >>> 6) & 0x1F] ?? 16_000_000;
    const mainOscDisabled = (rcc & 1) !== 0;
    const oscsrc = useRcc2 ? (rcc2 >>> 4) & 0x7 : (rcc >>> 4) & 0x3;
    const bypass = useRcc2 ? (rcc2 & (1 << 11)) !== 0 : (rcc & (1 << 11)) !== 0;
    let source;
    let sourceHz;
    switch (oscsrc) {
    case 0:
      source = "MOSC";
      sourceHz = mainOscHz;
      if (mainOscDisabled) {
        warning = "main oscillator selected while RCC.MOSCDIS=1 (the clock would stop on silicon)";
      }
      break;
    case 1: source = "PIOSC"; sourceHz = 16_000_000; break;
    case 2: source = "PIOSC/4"; sourceHz = 4_000_000; break;
    case 3: source = "LFIOSC"; sourceHz = 30_000; break;
    case 7: source = "32.768 kHz"; sourceHz = 32_768; break;
    default:
      source = "reserved";
      sourceHz = 16_000_000;
      warning = `reserved OSCSRC2 value ${oscsrc}`;
    }
    let pll = !bypass;
    const useSysDiv = (rcc & (1 << 22)) !== 0;
    if (pll) {
      if (!this.pllPowered) {
        warning = "PLL selected (BYPASS=0) while powered down; using the oscillator";
        pll = false;
      } else if (oscsrc !== 0 && oscsrc !== 1) {
        warning = `PLL reference must be MOSC or PIOSC (OSCSRC=${oscsrc})`;
      } else if (oscsrc === 0 && mainOscHz < 5_000_000) {
        warning = "PLL reference crystal below 5 MHz is not supported";
      }
    }
    if (pll) {
      let vcoHz;
      let divisor;
      if (useRcc2 && (rcc2 & (1 << 30)) !== 0) {
        vcoHz = 400_000_000;
        divisor = ((((rcc2 >>> 23) & 0x3F) << 1) | ((rcc2 >>> 22) & 1)) + 1;
      } else {
        vcoHz = 200_000_000;
        divisor = useRcc2 ? ((rcc2 >>> 23) & 0x3F) + 1 : ((rcc >>> 23) & 0xF) + 1;
      }
      const hz = Math.floor(vcoHz / divisor);
      if (hz > 80_000_000) {
        warning = `PLL divider gives ${hz} Hz; the TM4C123GH6PM maximum is 80 MHz`;
      }
      return { hz, source: `PLL(${source})`, pll: true, divisor, warning };
    }
    let divisor = 1;
    if (useSysDiv) {
      divisor = useRcc2 ? ((rcc2 >>> 23) & 0x3F) + 1 : ((rcc >>> 23) & 0xF) + 1;
    }
    return { hz: Math.floor(sourceHz / divisor), source, pll: false, divisor, warning };
  }
}

// --- I2C0, as a master (data sheet chapter 16) --------------------------------------

/** NVIC line of I2C0 (data sheet table 2-9). */
const I2C0_IRQ = 8;
/** I2C0's pins (data sheet table 23-5): PB2 is SCL and PB3 is SDA, each with 3 in its PCTL field. */
const I2C0_SCL = 2;
const I2C0_SDA = 3;
const I2C0_PCTL = 3;

/** I2CMCS as written: the command. */
const MCS_RUN = 1 << 0;
const MCS_START = 1 << 1;
const MCS_STOP = 1 << 2;
const MCS_HS = 1 << 4;
/** I2CMCS as read: the status. */
const MCS_BUSY = 1 << 0;
const MCS_ERROR = 1 << 1;
const MCS_ADRACK = 1 << 2;
const MCS_DATACK = 1 << 3;
const MCS_IDLE = 1 << 5;
const MCS_BUSBSY = 1 << 6;

const MCR_LPBK = 1 << 0;
const MCR_MFE = 1 << 4;
const MCR_SFE = 1 << 5;

/**
 * I2C0 sending to the devices wired to PB2 and PB3 (Machine.setI2cDevices). A
 * transfer takes its real time on the wire: an SCL period is 2 × (1 + TPR) × 10
 * system clocks, START and STOP take one each and a byte with its ACK nine, so a
 * device's address and one byte take 0.2 ms at 100 kHz. A device answers (ACK) when
 * it has power, both of its lines reach I2C0's pins, and the address is its own;
 * only then does the byte reach it, as an `i2c-transfer` event with the devices
 * that took it. Without an answer the address is followed by STOP, or by what the
 * program does next, and ERROR and ADRACK are set.
 */
class I2cMaster {
  constructor(machine) {
    this.machine = machine;
    this.name = "I2C0";
    this.base = 0x40020000;
    this.nextNs = Infinity;
    machine.timed.push(this);
    this.reset();
  }

  reset() {
    this.msa = 0;
    this.mdr = 0;
    this.mtpr = 1;
    this.mimr = 0;
    this.ris = 0;
    this.mcr = 0;
    this.mclkocnt = 0;
    this.mcr2 = 0;
    this.errors = 0;
    /** The transfer on the wire: { endNs, stop, address, data, devices }. */
    this.operation = null;
    /** The bus is held (a START without a STOP so far): { address, devices } that answered. */
    this.held = null;
    this.stuck = false; // a transfer started with SCL or SDA not on their pins: it never ends
    this.irqAsserted = false;
    this.reported = new Set();
    this.announced = null; // the last SCL rate reported
    this.unanswered = null; // the last missing answer reported
    this.nextNs = Infinity;
    this.machine.core?.setLine(I2C0_IRQ, false);
    this.machine.reschedule();
  }

  get clock() {
    return this.machine.sysctl.i2cClockEnabled(0);
  }

  get sclHz() {
    return this.machine.systemClockHz() / (20 * (1 + (this.mtpr & 0x7F)));
  }

  // --- Registers ----------------------------------------------------------------

  read(offset) {
    if (!this.clock) {
      this.machine.busFault(this.name, this.base + offset, "read", 0, "I2C0 clock is disabled (SYSCTL RCGCI2C)");
    }
    switch (offset) {
    case 0x000: return this.msa;
    case 0x004: return this.status();
    case 0x008: return this.mdr;
    case 0x00C: return this.mtpr;
    case 0x010: return this.mimr;
    case 0x014: return this.ris;
    case 0x018: return this.ris & this.mimr;
    case 0x020: return this.mcr;
    case 0x024: return this.mclkocnt;
    case 0x02C: return 0x3; // I2CMBMON: both lines released, as between transfers
    case 0x038: return this.mcr2;
    case 0xFC0: return 0x1; // I2CPP: high-speed capable
    case 0xFC4: return 0x1; // I2CPC
    case 0x01C:
      this.reportAccess(offset, "read", 0, "I2CMICR is write-only");
      return 0;
    default:
      this.reportAccess(offset, "read", 0, offset >= 0x800 && offset <= 0x820 ? "I2C0 is modeled as a master only" : "register not modeled");
      return 0;
    }
  }

  write(offset, value) {
    if (!this.clock) {
      this.machine.busFault(this.name, this.base + offset, "write", value, "I2C0 clock is disabled (SYSCTL RCGCI2C)");
    }
    switch (offset) {
    case 0x000: this.msa = value & 0xFF; return;
    case 0x004: this.command(value & 0x1F); return;
    case 0x008: this.mdr = value & 0xFF; return;
    case 0x00C:
      this.mtpr = value & 0x7F; // HS (bit 7) is write-only
      if (value & 0x80) {
        this.unsupported("high-speed", "I2CMTPR HS: high-speed mode is not modeled");
      }
      return;
    case 0x010:
      this.mimr = value & 0x3;
      this.updateInterrupt();
      return;
    case 0x01C:
      this.ris &= ~(value & 0x3);
      this.updateInterrupt();
      return;
    case 0x020:
      this.mcr = value & 0x71;
      if (value & MCR_SFE) {
        this.unsupported("slave", "I2CMCR SFE: I2C0 is modeled as a master only");
      }
      if (value & MCR_LPBK) {
        this.unsupported("loopback", "I2CMCR LPBK: loopback is not modeled");
      }
      return;
    case 0x024: this.mclkocnt = value & 0xFF; return;
    case 0x038: this.mcr2 = value & 0x70; return;
    case 0x014: case 0x018: case 0x02C: case 0xFC0:
      this.reportAccess(offset, "write", value, "register is read-only");
      return;
    default:
      this.reportAccess(offset, "write", value, offset >= 0x800 && offset <= 0x820 ? "I2C0 is modeled as a master only" : "register not modeled");
    }
  }

  /** I2CMCS as read. While BUSY is 1 the other status bits are not valid (data sheet), so none is shown. */
  status() {
    if (this.operation || this.stuck) {
      return MCS_BUSY | MCS_BUSBSY;
    }
    return this.errors | (this.held ? MCS_BUSBSY : MCS_IDLE);
  }

  // --- Transfers ----------------------------------------------------------------

  /** A write to I2CMCS (data sheet table 16-5). */
  command(value) {
    const run = (value & MCS_RUN) !== 0;
    const start = (value & MCS_START) !== 0;
    const stop = (value & MCS_STOP) !== 0;
    if (!(this.mcr & MCR_MFE)) {
      this.warn("not-master", "I2C0 MCS was written, but I2C0 is not a master (MCR bit 4, MFE, is 0), so nothing is sent and BUSY stays 0. Write MCR = (1 << 4) first.");
      return;
    }
    if (this.operation || this.stuck) {
      this.warn("busy", "I2C0 MCS was written during a transfer (MCS bit 0, BUSY, is 1): that command was lost. Wait until BUSY is 0.");
      return;
    }
    if (value & MCS_HS) {
      this.unsupported("high-speed", "I2CMCS HS: high-speed mode is not modeled");
    }
    if (run && start) {
      this.startTransfer(stop);
    } else if (run && this.held) {
      this.sendByte(stop);
    } else if (stop && !run && !start && this.held) {
      this.occupy({ bits: 1, stop: true, address: this.held.address, data: null, devices: [] });
    } else {
      this.warn("no-operation", `I2C0 MCS was written with 0x${hex2(value)} while ${this.held ? "the bus is held" : "the bus is idle"}: that is not an operation, so nothing is sent and BUSY stays 0. One byte is START, RUN and STOP: 0x07.`);
    }
  }

  /** START, the address in I2CMSA, and one byte if a device answers; then STOP if asked. */
  startTransfer(stop) {
    const problem = [this.routingProblem(I2C0_SCL, "SCL"), this.routingProblem(I2C0_SDA, "SDA")].filter(Boolean).join("; ");
    if (problem) {
      this.stuck = true;
      this.warn("pins", `I2C0 starts a transfer, but its pins are not set up (${problem}), so the bus does not move and BUSY stays 1.`);
      return;
    }
    this.announce();
    const address = this.msa >>> 1;
    const receive = (this.msa & 1) !== 0;
    if (receive) {
      this.unsupported("receive", "reading from a device (I2CMSA bit 0, R/S, is 1) is not modeled: MDR reads 0xFF. Clear bit 0 to write");
    }
    const devices = this.answering(address);
    this.errors = devices.length ? 0 : MCS_ERROR | MCS_ADRACK;
    this.held = { address, devices, receive };
    this.occupy({ bits: 1 + 9 + (devices.length ? 9 : 0) + (stop ? 1 : 0), stop, address, data: devices.length && !receive ? this.mdr : null, devices, missing: devices.length ? null : "ADRACK" });
  }

  /**
   * The next byte of a transfer that holds the bus, for the devices that answered its address and
   * can still hear it. One that lost a wire or its power meanwhile waits for the next START.
   */
  sendByte(stop) {
    const { address, devices: before, receive } = this.held;
    const devices = this.machine.i2cDevices.filter((device) => before.some(({ id }) => id === device.id) && device.address === address && !this.deviceProblem(device));
    this.held.devices = devices;
    this.errors = devices.length ? 0 : MCS_ERROR | MCS_DATACK;
    this.occupy({ bits: 9 + (stop ? 1 : 0), stop, address, data: devices.length && !receive ? this.mdr : null, devices, missing: before.length && !devices.length ? "DATACK" : null });
  }

  occupy({ bits, ...operation }) {
    this.operation = { ...operation, endNs: this.machine.nowNs() + (bits * 1e9) / this.sclHz };
    this.nextNs = this.operation.endNs;
    this.machine.reschedule();
  }

  fire() {
    const { stop, address, data, devices, missing } = this.operation;
    this.operation = null;
    this.nextNs = Infinity;
    if (this.held?.receive && devices.length) {
      this.mdr = 0xFF;
    }
    if (stop) {
      this.held = null;
    }
    if (data !== null) {
      this.unanswered = null;
      this.machine.emit("i2c-transfer", { peripheral: this.name, address, data, devices: devices.map((device) => device.id) });
    }
    if (missing) {
      this.reportUnanswered(address, missing);
    }
    this.ris |= 1;
    this.updateInterrupt();
  }

  /** The devices that acknowledge `address` now. */
  answering(address) {
    const port = this.machine.gpio[1];
    if (!(port.odr & (1 << I2C0_SDA))) {
      this.warn("open-drain", "I2C0's SDA (PB3) is not open drain (GPIOB ODR bit 3 is 0): I2C0 drives the line HIGH itself, so a device cannot pull it LOW to answer. Set GPIOB->ODR bit 3.");
      return [];
    }
    return this.machine.i2cDevices.filter((device) => device.address === address && !this.deviceProblem(device));
  }

  /** Why a device cannot hear I2C0 (null: it can). */
  deviceProblem({ id, powered, scl, sda, fault }) {
    if (!powered) {
      return `${id} has no power`;
    }
    if (fault) {
      return fault;
    }
    const [hasScl, hasSda] = [scl.includes("PB2"), sda.includes("PB3")];
    if (hasScl && hasSda) {
      return null;
    }
    if (scl.includes("PB3") && sda.includes("PB2")) {
      return `${id} has SDA and SCL swapped`;
    }
    return `${id}'s ${[hasSda ? null : "SDA is not wired to PB3", hasScl ? null : "SCL is not wired to PB2"].filter(Boolean).join(" and its ")}`;
  }

  /** Says once why nothing answered (`bit`: ADRACK or DATACK), and again after an answer or when the reason changes. */
  reportUnanswered(address, bit) {
    const found = this.machine.i2cDevices.map((device) => this.deviceProblem(device) ?? `${device.id} is at 0x${hex2(device.address)}`);
    const why = found.length ? `${found.join("; ")}.` : "No I2C device is in the circuit.";
    if (this.unanswered === `${address} ${why}`) {
      return;
    }
    this.unanswered = `${address} ${why}`;
    this.machine.emit("i2c-warning", {
      peripheral: this.name,
      warning: "no-answer",
      address,
      detail: `I2C0: nothing answered at address 0x${hex2(address)} (no ACK, so ERROR and ${bit} are 1 in MCS). ${why}`,
    });
  }

  /** What keeps a pin from I2C0: AFSEL, PCTL or DEN (null: nothing). */
  routingProblem(pin, signal) {
    const port = this.machine.gpio[1];
    const bit = 1 << pin;
    if (!port.clock) {
      return signal === "SCL" ? "the GPIOB clock is off" : null;
    }
    const field = (port.pctl >>> (4 * pin)) & 0xF;
    const missing = [
      port.afsel & bit ? null : `GPIOB AFSEL bit ${pin} is 0`,
      field === I2C0_PCTL ? null : `its GPIOB PCTL field (bits ${4 * pin + 3}:${4 * pin}) is ${field}, not ${I2C0_PCTL}`,
      port.den & bit ? null : `GPIOB DEN bit ${pin} is 0`,
    ].filter(Boolean);
    return missing.length ? `PB${pin} is not I2C0${signal}: ${missing.join(", ")}` : null;
  }

  // --- Reports ------------------------------------------------------------------

  /** The SCL rate, when a transfer first uses it. */
  announce() {
    const sclHz = Math.round(this.sclHz);
    if (sclHz === this.announced) {
      return;
    }
    this.announced = sclHz;
    this.machine.emit("i2c-configured", { peripheral: this.name, sclHz, mtpr: this.mtpr, clockHz: this.machine.systemClockHz() });
    const slow = this.machine.i2cDevices.filter((device) => device.maxHz && sclHz > device.maxHz * 1.05);
    if (slow.length) {
      this.warn("too-fast", `I2C0 runs SCL at ${Math.round(sclHz / 1000)} kHz, but ${slow.map((device) => device.id).join(" and ")} is rated for ${slow[0].maxHz / 1000} kHz and may miss bytes on the bench. TPR = clock / (20 × SCL) − 1.`);
    }
  }

  updateInterrupt() {
    const asserted = (this.ris & this.mimr) !== 0;
    if (asserted === this.irqAsserted) {
      return;
    }
    this.irqAsserted = asserted;
    this.machine.core?.setLine(I2C0_IRQ, asserted);
    this.machine.emit("interrupt-line-changed", { peripheral: this.name, asserted, mis: hex(this.ris & this.mimr) });
  }

  once(key, type, fields) {
    if (!this.reported.has(key)) {
      this.reported.add(key);
      this.machine.emit(type, { peripheral: this.name, ...fields });
    }
  }

  warn(key, detail) {
    this.once(key, "i2c-warning", { warning: key, detail });
  }

  unsupported(key, detail) {
    this.once(key, "unsupported-feature", { feature: key, detail });
  }

  reportAccess(offset, access, value, reason) {
    this.once(`access:${offset}:${access}`, "unsupported-register-access", { address: hex(this.base + offset), offset: hex(offset), access, value: hex(value), reason });
  }
}

// --- GPIO port (TM4C123GPIO.cs) ---------------------------------------------------

const MAX_CHANGES_PER_WINDOW = 500;
const WINDOW_NS = 5_000_000;
/** 7 in a pin's PCTL field is its timer signal, TnCCP0 (timer half A) or TnCCP1 (B). */
const CCP_PCTL = 7;
/** The pins that carry TIMER0-5's CCP signals (data sheet table 11-2): pin index (port * 8 + pin) → [timer, half]. */
const CCP_PINS = new Map(Object.entries({
  PB6: "0A", PF0: "0A", PB7: "0B", PF1: "0B", PB4: "1A", PF2: "1A", PB5: "1B", PF3: "1B", PB0: "2A", PF4: "2A", PB1: "2B",
  PB2: "3A", PB3: "3B", PC0: "4A", PC1: "4B", PC2: "5A", PC3: "5B",
}).map(([pin, half]) => ["ABCDEF".indexOf(pin[1]) * 8 + Number(pin[2]), [Number(half[0]), half[1]]]));
const UNLOCK_KEY = 0x4C4F434B;
/** GPIOAFSEL, GPIODEN, GPIOAMSEL and GPIOPCTL: what hands a pin to a peripheral. */
const PIN_SETUP = [0x420, 0x51C, 0x528, 0x52C];
const LEVEL = { floating: "floating", low: "low", high: "high", conflict: "conflict" };

/** NVIC lines of GPIO ports A-F (tm4c123gh6pm.repl). */
const GPIO_IRQS = [0, 1, 2, 3, 4, 30];

class GpioPort {
  constructor(machine, port) {
    this.machine = machine;
    this.port = port;
    this.name = `GPIO${"ABCDEF"[port]}`;
    this.prefix = `P${"ABCDEF"[port]}`;
    this.base = port < 4 ? 0x40004000 + 0x1000 * port : 0x40024000 + 0x1000 * (port - 4);
    this.protectedPins = { C: 0x0F, D: 0x80, F: 0x01 }["ABCDEF"[port]] ?? 0;
    this.resetAfsel = port === 2 ? 0x0F : 0;
    this.resetDen = port === 2 ? 0x0F : 0;
    this.resetPur = port === 2 ? 0x0F : 0;
    this.resetPctl = port === 2 ? 0x00001111 : 0;
    this.analogPins = { B: 0x30, D: 0x0F, E: 0x3F }["ABCDEF"[port]] ?? 0;
    this.qeiPins = [...QEI_PINS.keys()].reduce((pins, pin) => (pin >>> 3 === port ? pins | (1 << (pin & 7)) : pins), 0);
    this.qeiSeen = 0; // the pins that carry a QEI signal now, and in bits 15:8 their levels
    this.levels = new Array(8).fill(LEVEL.floating);
    this.drives = new Array(8).fill("none");
    this.sources = new Array(8).fill(null); // the timer half that drives a pin ("TIMER1A"), null for the port's own output
    this.externalDriven = 0;
    this.externalLevel = 0;
    this.busPullUps = 0; // pins held HIGH by an I2C device's pull-up resistors (Machine.setI2cDevices)
    this.trigPins = 0; // pins on a distance sensor's TRIG (Machine.setDistanceSensors)
    this.echoHigh = 0; // and those that a sensor's ECHO drives HIGH, or LOW
    this.echoLow = 0;
    // The pins this port's outputs drive, and their levels, as last resolved (for linked pins on other ports).
    this.drivenMask = 0;
    this.drivenBits = 0;
    this.inputValue = 0;
    this.updateCount = 0;
    this.unreportedPins = 0;
    this.floatingReadReported = 0;
    this.floatingPins = 0xFF;
    this.irqAsserted = false;
    this.rates = Array.from({ length: 8 }, () => ({ windowStartNs: 0, changes: 0, fast: false, announced: false, skipped: 0 }));
    this.resetRegisters();
  }

  powerOn(cause) {
    this.resetRegisters();
    this.resolve(false);
    this.snapshot(cause);
  }

  resetRegisters() {
    this.data = 0;
    this.dir = 0;
    this.is = 0;
    this.ibe = 0;
    this.iev = 0;
    this.im = 0;
    this.ris = 0;
    this.afsel = this.resetAfsel;
    this.dr2r = 0xFF;
    this.dr4r = 0;
    this.dr8r = 0;
    this.odr = 0;
    this.pur = this.resetPur;
    this.pdr = 0;
    this.slr = 0;
    this.den = this.resetDen;
    this.locked = true;
    this.commit = 0xFF & ~this.protectedPins;
    this.amsel = 0;
    this.pctl = this.resetPctl;
    this.reportedAlternateFunctions = 0;
    this.adcctl = 0;
    this.dmactl = 0;
  }

  get clock() {
    return this.machine.sysctl.gpioClockEnabled(this.port);
  }

  read(offset) {
    this.requireClock(offset, "read", 0);
    if (offset < 0x400) {
      const mask = (offset >>> 2) & 0xFF;
      this.reportFloatingReads(mask);
      return this.readDataValue() & mask;
    }
    switch (offset) {
    case 0x400: return this.dir;
    case 0x404: return this.is;
    case 0x408: return this.ibe;
    case 0x40C: return this.iev;
    case 0x410: return this.im;
    case 0x414: return this.ris;
    case 0x418: return this.ris & this.im;
    case 0x420: return this.afsel;
    case 0x500: return this.dr2r;
    case 0x504: return this.dr4r;
    case 0x508: return this.dr8r;
    case 0x50C: return this.odr;
    case 0x510: return this.pur;
    case 0x514: return this.pdr;
    case 0x518: return this.slr;
    case 0x51C: return this.den;
    case 0x520: return this.locked ? 1 : 0;
    case 0x524: return this.commit;
    case 0x528: return this.amsel;
    case 0x52C: return this.pctl;
    case 0x530: return this.adcctl;
    case 0x534: return this.dmactl;
    case 0x41C:
      this.reportUnsupported(offset, "read", 0, "GPIOICR is write-only");
      return 0;
    default:
      this.reportUnsupported(offset, "read", 0, "register not modeled");
      return 0;
    }
  }

  write(offset, raw) {
    this.requireClock(offset, "write", raw);
    if (offset < 0x400) {
      const mask = (offset >>> 2) & 0xFF;
      const data = (this.data & ~mask) | (raw & mask);
      if (data !== this.data) {
        this.data = data;
        if (this.afsel !== this.resetAfsel) {
          this.reportDigitalAlternateFunctions();
        }
        this.update();
      }
      return;
    }
    const value = raw & 0xFF;
    switch (offset) {
    case 0x400: this.dir = value; break;
    case 0x404: this.is = value; break;
    case 0x408: this.ibe = value; break;
    case 0x40C: this.iev = value; break;
    case 0x410: this.im = value; break;
    case 0x41C: this.ris &= ~value; break;
    case 0x420:
      this.afsel = this.committed("GPIOAFSEL", this.afsel, value);
      this.reportDigitalAlternateFunctions();
      break;
    case 0x500: this.dr2r = value; this.dr4r &= ~value; this.dr8r &= ~value; break;
    case 0x504: this.dr4r = value; this.dr2r &= ~value; this.dr8r &= ~value; break;
    case 0x508: this.dr8r = value; this.dr2r &= ~value; this.dr4r &= ~value; break;
    case 0x50C: this.odr = value; break;
    case 0x510:
      this.pur = this.committed("GPIOPUR", this.pur, value);
      this.pdr &= ~this.pur;
      break;
    case 0x514:
      this.pdr = this.committed("GPIOPDR", this.pdr, value);
      this.pur &= ~this.pdr;
      break;
    case 0x518: this.slr = value; break;
    case 0x51C: this.den = this.committed("GPIODEN", this.den, value); break;
    case 0x520:
      this.locked = (raw >>> 0) !== UNLOCK_KEY;
      return;
    case 0x524:
      if (this.locked) {
        this.machine.emit("locked-register-write-ignored", { peripheral: this.name, register: "GPIOCR", value: hex(value) });
        return;
      }
      this.commit = (this.commit & ~this.protectedPins) | (value & this.protectedPins) | (0xFF & ~this.protectedPins);
      return;
    case 0x528:
      this.amsel = value;
      if ((this.amsel & ~this.analogPins) !== 0) {
        this.reportUnsupportedFeature("analog-mode", `AMSEL=0x${hex2(this.amsel)}: pins 0x${hex2(this.amsel & ~this.analogPins)} have no analog function`);
      }
      break;
    case 0x52C:
      this.pctl = raw >>> 0;
      this.reportDigitalAlternateFunctions();
      break;
    case 0x530:
      this.adcctl = value;
      if (this.adcctl !== 0) {
        this.reportUnsupportedFeature("adc-trigger", "GPIOADCCTL ADC triggers are not modeled");
      }
      break;
    case 0x534:
      this.dmactl = value;
      if (this.dmactl !== 0) {
        this.reportUnsupportedFeature("dma-trigger", "GPIODMACTL uDMA triggers are not modeled");
      }
      break;
    case 0x414:
    case 0x418:
      this.reportUnsupported(offset, "write", value, "register is read-only");
      return;
    default:
      this.reportUnsupported(offset, "write", value, "register not modeled");
      return;
    }
    if (PIN_SETUP.includes(offset)) {
      this.machine.pinSetups += 1;
    }
    this.update();
  }

  /** An external source drives the pin (`high` true/false), or releases it (null). */
  drive(pin, high) {
    const bit = 1 << pin;
    if (high === null) {
      this.externalDriven &= ~bit;
      this.externalLevel &= ~bit;
    } else {
      this.externalDriven |= bit;
      this.externalLevel = high ? this.externalLevel | bit : this.externalLevel & ~bit;
    }
    this.update();
  }

  /** This port's pins among `names` (a set of "PB5"), as bits. */
  pinsOf(names) {
    return [0, 1, 2, 3, 4, 5, 6, 7].reduce((pins, pin) => (names.has(`${this.prefix}${pin}`) ? pins | (1 << pin) : pins), 0);
  }

  requireClock(offset, access, value) {
    if (this.clock) {
      return;
    }
    this.machine.busFault(this.name, this.base + offset, access, value, "GPIO port clock is disabled (SYSCTL RCGCGPIO)");
  }

  committed(register, current, requested) {
    const blocked = (current ^ requested) & ~this.commit & 0xFF;
    if (blocked !== 0) {
      this.machine.emit("commit-protected-write-ignored", {
        peripheral: this.name,
        register,
        bits: hex(blocked),
        reason: "GPIOCR does not commit these bits; unlock GPIOLOCK and set GPIOCR first",
      });
    }
    return (current & ~this.commit) | (requested & this.commit);
  }

  reportDigitalAlternateFunctions() {
    let analogSetup = 0;
    for (let pin = 0; pin < 8; pin++) {
      if (((this.pctl >>> (4 * pin)) & 0xF) === 0) {
        analogSetup |= 1 << pin;
      }
    }
    // PA0 and PA1 with PCTL 1 are U0Rx and U0Tx, which the UART0 model drives (uart.js); with PCTL still 0 they
    // wait for it (the lab sets AFSEL first), and if it never comes UART0 says which pin setting is missing.
    const uart0 = this.port === 0 ? [0, 1].reduce((pins, pin) => (((this.pctl >>> (4 * pin)) & 0xF) <= 1 ? pins | (1 << pin) : pins), 0) : 0;
    // The same for PB2 and PB3 with PCTL 3, which are I2C0's SCL and SDA (I2cMaster).
    const i2c0 = this.port === 1 ? [I2C0_SCL, I2C0_SDA].reduce((pins, pin) => ([0, I2C0_PCTL].includes((this.pctl >>> (4 * pin)) & 0xF) ? pins | (1 << pin) : pins), 0) : 0;
    // And for the pins that carry a timer's signal with PCTL 7 (timers.js), which PWM mode drives, or a QEI's with PCTL 6
    // (qei.js). With PCTL still 0 they wait for it too, but not once the program writes a 1 to their DATA: it takes them for
    // GPIO outputs.
    let carried = 0;
    let waiting = 0;
    let debug = 0; // PC0-PC3 as they are from reset on, the debugger's (PCTL 1), whatever the program does with the others
    for (let pin = 0; pin < 8; pin++) {
      const bit = 1 << pin;
      const field = (this.pctl >>> (4 * pin)) & 0xF;
      const ccp = CCP_PINS.has(this.port * 8 + pin);
      const qei = (this.qeiPins & bit) !== 0;
      carried |= (ccp && field === CCP_PCTL) || (qei && field === QEI_PCTL) ? bit : 0;
      waiting |= field === 0 && (ccp || qei) ? bit : 0;
      debug |= field === 1 ? this.resetAfsel & bit : 0;
    }
    if (!(this.afsel & waiting & (this.data | this.reportedAlternateFunctions))) {
      carried |= waiting;
    }
    const digital = this.afsel & ~(this.analogPins & analogSetup) & ~uart0 & ~i2c0 & ~carried & ~debug;
    if (digital !== 0 && (digital & ~this.reportedAlternateFunctions) !== 0) {
      this.reportUnsupportedFeature("alternate-function", `AFSEL=0x${hex2(this.afsel)}: digital alternate functions on pins 0x${hex2(digital)} are not modeled; those pins are not driven by GPIO`);
    }
    this.reportedAlternateFunctions = digital;
  }

  update() {
    this.resolve(true);
  }

  /**
   * What keeps a QEI signal off a pin that can carry one: the setting that is missing, or "" when the pin carries it.
   * Null when nothing is set up for it.
   */
  qeiPinProblem(pin) {
    const bit = 1 << pin;
    const field = (this.pctl >>> (4 * pin)) & 0xF;
    if (!this.clock || (!(this.afsel & bit) && field !== QEI_PCTL)) {
      return null;
    }
    return !(this.afsel & bit) ? `bit ${pin} of ${this.name}'s AFSEL is 0, not 1`
      : field !== QEI_PCTL ? `bits ${4 * pin + 3}:${4 * pin} of ${this.name}'s PCTL are ${field}, not ${QEI_PCTL}`
      : this.den & bit ? "" : `bit ${pin} of ${this.name}'s DEN is 0, not 1`;
  }

  /** The level of the QEI signal on a pin, true for HIGH; null while the pin carries none. */
  qeiLevel(pin) {
    return this.qeiPinProblem(pin) === "" ? (this.inputValue & (1 << pin)) !== 0 : null;
  }

  /** Tells the QEIs when a pin that carries one of their signals changes its level, or begins or ceases to carry one. */
  followQei() {
    let seen = 0;
    for (let pin = 0; pin < 8; pin++) {
      if (this.qeiPins & (1 << pin)) {
        const level = this.qeiLevel(pin);
        seen |= level === null ? 0 : (level ? 0x101 : 1) << pin;
      }
    }
    if (seen !== this.qeiSeen) {
      this.qeiSeen = seen;
      for (const qei of this.machine.qei) {
        qei.inputsChanged();
      }
    }
  }

  /**
   * 1 or 0 while this pin's own output drives it: its DATA bit, or the timer it is handed to (AFSEL = 1). Else null
   * (input, open drain high, another alternate function, no clock).
   */
  drivenLevel(pin) {
    const bit = 1 << pin;
    if (!this.clock || !(this.den & bit)) {
      return null;
    }
    const level = this.afsel & bit ? this.timerLevel(pin) : this.dir & bit ? (this.data & bit) !== 0 : null;
    return level === null || (level && this.odr & bit) ? null : level ? 1 : 0;
  }

  /** The timer half whose signal is on a pin (7 in its PCTL field): [timer, "A"|"B"], or undefined. */
  timerSignal(pin) {
    return ((this.pctl >>> (4 * pin)) & 0xF) === CCP_PCTL ? CCP_PINS.get(this.port * 8 + pin) : undefined;
  }

  /**
   * What keeps the timer signal off a CCP pin that is handed to a peripheral (AFSEL = 1): the setting that is missing, or ""
   * when the pin carries it. Null when the pin is not handed over, or to another peripheral.
   */
  timerPinProblem(pin) {
    const bit = 1 << pin;
    const field = (this.pctl >>> (4 * pin)) & 0xF;
    if (!this.clock || !(this.afsel & bit) || ![0, CCP_PCTL].includes(field) || (field === 0 && this.amsel & bit)) {
      return null;
    }
    return field !== CCP_PCTL ? `bits ${4 * pin + 3}:${4 * pin} of ${this.name}'s PCTL are 0, not 7`
      : this.den & bit ? "" : `bit ${pin} of ${this.name}'s DEN is 0, not 1`;
  }

  /** The level of the timer signal on a pin handed to it: true, false, or null when no timer drives it. */
  timerLevel(pin) {
    const signal = this.timerSignal(pin);
    return signal ? this.machine.timers[signal[0]].halves[signal[1] === "A" ? 0 : 1].output : null;
  }

  /** The timer whose signal this pin can carry changed it. */
  timerOutputChanged(pin) {
    if (this.afsel & (1 << pin)) {
      this.update();
    }
  }

  resolve(emitChanges) {
    const clock = this.clock;
    let newInput = 0;
    let changed = 0;
    let floating = 0;
    let drivenMask = 0;
    let drivenBits = 0;
    for (let pin = 0; pin < 8; pin++) {
      const bit = 1 << pin;
      let level;
      let drive;
      const driven = this.drivenLevel(pin);
      const outputDriving = driven !== null;
      // A distance sensor's ECHO is an output: what else the circuit puts on the pin (a divider to GND) gives way.
      const echoing = ((this.echoHigh | this.echoLow) & bit) !== 0;
      const externalDriving = !echoing && (this.externalDriven & bit) !== 0;
      // What the pins linked to this one drive (setPinLinks): a pressed keypad key, for example.
      let linkedHigh = false;
      let linkedLow = false;
      for (const other of this.machine.pinLinks.get(this.port * 8 + pin) ?? []) {
        const linked = this.machine.gpio[other >>> 3].drivenLevel(other & 7);
        linkedHigh ||= linked === 1;
        linkedLow ||= linked === 0;
      }
      const own = driven === 1;
      const high = (externalDriving && (this.externalLevel & bit) !== 0) || linkedHigh || (this.echoHigh & bit) !== 0;
      const low = (externalDriving && (this.externalLevel & bit) === 0) || linkedLow || (this.echoLow & bit) !== 0;
      if (outputDriving) {
        drivenMask |= bit;
        drivenBits |= own ? bit : 0;
      }
      if (outputDriving && (own ? low : high)) {
        level = LEVEL.conflict;
        drive = "conflict";
      } else if (outputDriving) {
        level = own ? LEVEL.high : LEVEL.low;
        drive = "output";
      } else if (high && low) {
        level = LEVEL.conflict; // two linked outputs disagree (or one and an external source)
        drive = "conflict";
      } else if (high || low) {
        level = high ? LEVEL.high : LEVEL.low;
        drive = echoing ? "echo" : "external";
      } else if (this.busPullUps & bit) {
        level = LEVEL.high; // stronger than the chip's own pull resistors
        drive = "i2c-pull-up";
      } else if (clock && this.pur & bit) {
        level = LEVEL.high;
        drive = "pull-up";
      } else if (clock && this.pdr & bit) {
        level = LEVEL.low;
        drive = "pull-down";
      } else {
        level = LEVEL.floating;
        drive = "none";
      }
      if (clock && this.den & bit && level === LEVEL.high) {
        newInput |= bit;
      }
      const signal = outputDriving && this.afsel & bit ? this.timerSignal(pin) : undefined;
      const source = signal ? `TIMER${signal.join("")}` : null;
      if (emitChanges && (this.levels[pin] !== level || this.drives[pin] !== drive || this.sources[pin] !== source)) {
        changed |= bit;
      }
      this.levels[pin] = level;
      this.drives[pin] = drive;
      this.sources[pin] = source;
      floating = level === LEVEL.floating ? floating | bit : floating;
    }
    this.floatingPins = floating;
    if (emitChanges) {
      this.emitPinChanges(this.pinsToReport(changed));
      this.floatingReadReported &= ~(this.inputValue ^ newInput);
      this.updateInterrupts(this.inputValue, newInput);
    }
    this.inputValue = newInput;
    if (this.afsel & this.qeiPins || this.qeiSeen) {
      this.followQei();
    }
    if (this.trigPins) {
      this.machine.trigChanged();
    }
    // Pins on other ports linked to an output that changed see the change now.
    const drivenChanged = (drivenMask ^ this.drivenMask) | ((drivenBits ^ this.drivenBits) & drivenMask);
    this.drivenMask = drivenMask;
    this.drivenBits = drivenBits;
    if (drivenChanged && this.machine.pinLinks.size) {
      const ports = new Set();
      for (let pin = 0; pin < 8; pin++) {
        if (drivenChanged & (1 << pin)) {
          for (const other of this.machine.pinLinks.get(this.port * 8 + pin) ?? []) {
            ports.add(other >>> 3);
          }
        }
      }
      ports.delete(this.port); // resolved above, with this port's new outputs
      for (const port of ports) {
        this.machine.gpio[port].resolve(emitChanges);
      }
    }
  }

  pinsToReport(changed) {
    if (changed === 0) {
      return 0;
    }
    const now = this.machine.nowNs();
    for (let pin = 0; pin < 8; pin++) {
      const bit = 1 << pin;
      if ((changed & bit) === 0) {
        continue;
      }
      const rate = this.rates[pin];
      if (now - rate.windowStartNs >= WINDOW_NS) {
        rate.fast = rate.changes > MAX_CHANGES_PER_WINDOW && now - rate.windowStartNs < 2 * WINDOW_NS;
        rate.windowStartNs = now;
        rate.changes = 0;
      }
      rate.changes++;
      if (!rate.fast && rate.changes > MAX_CHANGES_PER_WINDOW) {
        rate.fast = true;
        if (!rate.announced && !this.sources[pin]) { // each report of a timer's signal states the whole of it (sourceOf)
          rate.announced = true;
          this.machine.emit("pin-changes-summarized", {
            pin: { partId: "board1", pinId: `${this.prefix}${pin}` },
            detail: `${this.prefix}${pin} changes faster than the page can show (more than ${MAX_CHANGES_PER_WINDOW} times in ${WINDOW_NS / 1_000_000} ms of simulated time). The program runs as written, but only some of the changes are shown. Add a delay to see each one.`,
          });
        }
      }
      if (rate.fast && rate.changes > 1) {
        rate.skipped++;
        this.unreportedPins |= bit;
        changed &= ~bit;
      }
    }
    return changed;
  }

  emitPinChanges(changed) {
    if (changed === 0) {
      return;
    }
    this.unreportedPins &= ~changed;
    this.updateCount++;
    let size = 0;
    for (let pin = 0; pin < 8; pin++) {
      if (changed & (1 << pin)) {
        size++;
      }
    }
    let index = 0;
    for (let pin = 0; pin < 8; pin++) {
      if ((changed & (1 << pin)) === 0) {
        continue;
      }
      const { skipped } = this.rates[pin];
      this.rates[pin].skipped = 0;
      this.machine.emit("digital-pin-changed", {
        pin: { partId: "board1", pinId: `${this.prefix}${pin}` },
        level: levelJson(this.levels[pin]),
        state: this.levels[pin],
        drive: this.drives[pin],
        ...this.sourceOf(pin),
        update: this.updateCount,
        updateIndex: index++,
        updateSize: size,
        ...(skipped ? { skipped } : {}),
      });
    }
  }

  paused() {
    this.emitPinChanges(this.unreportedPins);
  }

  updateInterrupts(oldInput, newInput) {
    const rising = ~oldInput & newInput & 0xFF;
    const falling = oldInput & ~newInput & 0xFF;
    const edgeSensitive = ~this.is & 0xFF;
    const bothEdges = (rising | falling) & this.ibe;
    const singleEdge = ((rising & this.iev) | (falling & ~this.iev)) & ~this.ibe;
    this.ris |= (bothEdges | singleEdge) & edgeSensitive;
    const levelMatch = ~(newInput ^ this.iev) & 0xFF;
    this.ris = (this.ris & edgeSensitive) | (levelMatch & this.is);
    const asserted = (this.ris & this.im) !== 0;
    if (asserted !== this.irqAsserted) {
      this.irqAsserted = asserted;
      this.machine.core?.setLine(GPIO_IRQS[this.port], asserted);
      this.machine.emit("interrupt-line-changed", { peripheral: this.name, asserted, mis: hex(this.ris & this.im) });
    }
  }

  /** Why pin `pin` cannot be sampled by the ADC now (null: it can). */
  analogInputProblem(pin) {
    const bit = 1 << pin;
    if (!(this.analogPins & bit)) {
      return `${this.prefix}${pin} has no analog function`;
    }
    if (!this.machine.sysctl.gpioClockEnabled(this.port)) {
      return `${this.name} clock is disabled`;
    }
    if (!(this.amsel & bit)) {
      return `GPIOAMSEL bit ${pin} is 0 (analog isolation enabled)`;
    }
    if (this.den & bit) {
      return `GPIODEN bit ${pin} is 1 (digital buffer enabled on an analog input)`;
    }
    return null;
  }

  readDataValue() {
    const outputs = this.dir & this.den & ~this.afsel;
    return ((this.data & outputs) | (this.inputValue & ~outputs)) & this.den & 0xFF;
  }

  reportFloatingReads(mask) {
    const fresh = mask & this.den & ~this.dir & this.floatingPins & ~this.floatingReadReported;
    if (fresh !== 0) {
      this.floatingReadReported |= fresh;
      this.machine.emit("floating-input-read", {
        peripheral: this.name,
        bits: hex(fresh),
        reason: "input has no driver or pull resistor; value is undefined on silicon and read as 0 here",
      });
    }
  }

  snapshot(cause) {
    this.machine.emit("port-snapshot", {
      peripheral: this.name,
      partId: "board1",
      cause,
      pins: this.levels.map((level, pin) => ({ pinId: `${this.prefix}${pin}`, level: levelJson(level), state: level, drive: this.drives[pin], ...this.sourceOf(pin) })),
    });
  }

  /** For the events of a pin that a timer drives: { source: "TIMER1A", pwm: { duty, periodNs } }, without `pwm` while it is off or one-shot; else nothing. */
  sourceOf(pin) {
    const at = this.sources[pin] && this.timerSignal(pin);
    if (!at) {
      return null;
    }
    const { signal } = this.machine.timers[at[0]].halves[at[1] === "A" ? 0 : 1];
    return { source: this.sources[pin], ...(signal && { pwm: signal }) };
  }

  reportUnsupported(offset, access, value, reason) {
    this.machine.emit("unsupported-register-access", {
      peripheral: this.name,
      address: hex(this.base + offset),
      offset: hex(offset),
      access,
      value: hex(value),
      reason,
    });
  }

  reportUnsupportedFeature(feature, detail) {
    this.machine.emit("unsupported-feature", { peripheral: this.name, feature, detail });
  }
}

function levelJson(level) {
  return level === LEVEL.high ? 1 : level === LEVEL.low ? 0 : null;
}

function hex2(v) {
  return (v & 0xFF).toString(16).toUpperCase().padStart(2, "0");
}
