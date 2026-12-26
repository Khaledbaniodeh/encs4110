/*
 * TM4C123 Simulator — offline edition: the simulator service, in the page.
 *
 * Original project code. Answers the same requests as the orchestrator
 * (apps/orchestrator/src/server.js) — health, examples, build, sessions,
 * control, inputs — and sends the same session messages, numbered the same
 * way, so the page runs unchanged. Instead of GCC and Renode it uses the
 * offline C compiler (cc/) and the JavaScript register models (machine.js).
 */
import { ANALOG_INPUTS, ANALOG_LIMITS, BOARD_INPUTS, MAX_LINK_GROUPS, areCircuitChanges } from "../board-state.js";
import { GATES, gpioSetupReads, registerReads, registerRows } from "../registers.js";
import { MAX_WATCHED, decodeVariable, wordsOf } from "../watch.js";
import { SONAR } from "../workspace/distance-sensor.js";
import { compileProject } from "./cc/index.js";
import { createLibrary } from "./libc.js";
import { CpuFault, Machine } from "./machine.js";
import { SerialPort } from "./uart.js";
import { RAM_BASE, STACK_TOP } from "./cc/codegen.js";

export const ENGINE_VERSION = "0.1.0";
const MAX_HISTORY = 10_000;
const MAX_BUILDS = 8;
const SLICE_WALL_MS = 8; // a slice runs about this long, then the page gets the event loop back
const STATUS_EVERY_MS = 250;
const MAX_WAIT_NS = 1e9; // the longest wait of timePasses()
/** What a row of timed changes brings about is told in groups, this far apart: the page draws anew for each, in the simulation's time. */
const TELL_EVERY_MS = 50;
/** While the register panel is open, or variables are watched, they are read at most this often (as the server does). */
const PANEL_SAMPLE_MS = 250;
/** One device per 7-bit address at most. */
const MAX_I2C_DEVICES = 128;
const MAX_DISTANCE_SENSORS = 32;

export class OfflineEngine {
  /**
   * `examples`: as GET /api/examples returns them; `headers`, `deviceSources`:
   * see cc/index.js. `clock()` gives wall milliseconds; `schedule(fn, ms)` runs
   * fn later (0: as soon as the page is idle).
   */
  constructor({ examples, headers, deviceSources, clock = () => performance.now(), schedule = defaultSchedule }) {
    this.examples = examples;
    this.headers = headers;
    this.deviceSources = deviceSources;
    this.clock = clock;
    this.schedule = schedule;
    this.builds = new Map();
    this.active = null;
    this.nextId = 1;
  }

  /** One API request. Returns { status, body }. */
  async request(method, url, body) {
    try {
      return await this.route(method, url, body);
    } catch (error) {
      return { status: error.status ?? 500, body: { error: error.message } };
    }
  }

  async route(method, url, body) {
    const path = url.split("?")[0];
    const parts = path.split("/").filter(Boolean);
    if (method === "GET" && path === "/api/health") {
      return {
        status: 200,
        body: {
          ok: true,
          mode: "offline",
          edition: "offline",
          isolation: "Runs in this browser tab: the code is compiled and executed here and never uploaded.",
          serialTerminal: { ports: ["UART0"] },
          i2c: { ports: ["I2C0"] },
          distanceSensors: true,
          toolchain: { gcc: null, renodePinned: null, offline: `TM4C123 browser engine ${ENGINE_VERSION}` },
        },
      };
    }
    if (method === "GET" && path === "/api/examples") {
      return { status: 200, body: { examples: this.examples } };
    }
    if (method === "POST" && path === "/api/build") {
      const files = body?.files ?? (typeof body?.source === "string" ? [{ name: "main.c", text: body.source }] : null);
      if (!Array.isArray(files) || files.some((f) => typeof f?.name !== "string" || typeof f?.text !== "string")) {
        return { status: 400, body: { error: "Expected { files: [{ name, text }] } or { source: string }" } };
      }
      const started = this.clock();
      const result = compileProject(files, { headers: this.headers, deviceSources: this.deviceSources });
      const durationMs = Math.round(this.clock() - started);
      if (!result.ok) {
        return { status: 200, body: { ok: false, error: result.error, diagnostics: result.diagnostics, log: result.log, durationMs } };
      }
      const buildId = `offline-build-${this.nextId++}`;
      this.builds.set(buildId, result.program);
      for (const id of this.builds.keys()) {
        if (this.builds.size <= MAX_BUILDS) {
          break;
        }
        if (this.active?.buildId !== id) {
          this.builds.delete(id);
        }
      }
      return { status: 200, body: { ok: true, buildId, diagnostics: result.diagnostics, log: result.log, elf: describe(result.program), durationMs } };
    }
    if (method === "POST" && path === "/api/sessions") {
      const program = this.builds.get(body?.buildId);
      if (!program) {
        return { status: 404, body: { error: "Unknown or expired build. Compile again." } };
      }
      this.active?.stop();
      const session = new Session(this, `offline-session-${this.nextId++}`, body.buildId, program);
      this.active = session;
      session.start(body.inputs && typeof body.inputs === "object" ? body.inputs : {}, body.autoRun === true);
      return { status: 201, body: { sessionId: session.id } };
    }
    if (parts[1] === "sessions" && parts[2]) {
      const session = this.active?.id === parts[2] ? this.active : null;
      if (!session) {
        return { status: 404, body: { error: "Unknown session" } };
      }
      if (method === "GET" && !parts[3]) {
        return { status: 200, body: { state: session.state } };
      }
      if (method === "POST" && parts[3] === "control") {
        switch (body?.action) {
        case "run": session.run(); break;
        case "pause": session.pause(); break;
        case "reset": session.reset(); break;
        case "stop":
          session.stop();
          if (this.active === session) {
            this.active = null;
          }
          break;
        default:
          return { status: 400, body: { error: `Unknown action: ${body?.action}` } };
        }
        return { status: 200, body: { state: session.state } };
      }
      if (method === "POST" && parts[3] === "registers") {
        session.registersOpen = body?.open === true;
        session.readPanelsIfHalted();
        return { status: 200, body: { open: session.registersOpen } };
      }
      if (method === "POST" && parts[3] === "watch") {
        const keys = Array.isArray(body?.keys) ? body.keys : [];
        const wanted = new Set(keys.slice(0, MAX_WATCHED).map(String));
        session.watched = (session.program.variables ?? []).filter((variable) => variable.watchable && wanted.has(variable.key));
        session.readPanelsIfHalted();
        return { status: 200, body: { watched: session.watched.map((variable) => variable.key) } };
      }
      if (method === "POST" && parts[3] === "wait") {
        return Number(body?.ns) > 0
          ? { status: 200, body: await session.timePasses(Number(body.ns), body.changes) }
          : { status: 400, body: { error: "ns must be a virtual time above 0" } };
      }
      if (method === "POST" && parts[3] === "input") {
        if (body.serial !== undefined) {
          session.serial(body);
        } else if (body.links !== undefined) {
          session.pinLinks(body.links);
        } else if (body.i2c !== undefined) {
          session.i2cDevices(body.i2c);
        } else if (body.distance !== undefined) {
          session.distanceSensors(body.distance);
        } else if (body.analog !== undefined) {
          session.analog(String(body.analog), body.volts === null ? null : Number(body.volts));
        } else if (body.temperature !== undefined) {
          session.temperature(Number(body.temperature));
        } else if (body.pin !== undefined) {
          session.drivePin(String(body.pin), String(body.level));
        } else {
          session.input(String(body.input), Boolean(body.pressed));
        }
        return { status: 200, body: { ok: true } };
      }
    }
    return { status: 404, body: { error: `Not found: ${method} ${path}` } };
  }

  /**
   * Follows a session's messages from number `after` on (the event stream).
   * Returns a function that stops following, or null for an unknown session.
   */
  subscribe(sessionId, after, onMessage) {
    const session = this.active?.id === sessionId ? this.active : null;
    return session ? session.connect(after, onMessage) : null;
  }
}

/** The page shows these as the build's "ELF" facts. */
function describe(program) {
  const textSize = program.code.length;
  const rodataSize = program.rodata.reduce((sum, r) => sum + r.bytes.length, 0);
  return {
    class: "JavaScript",
    machine: "(browser edition)",
    entry: program.entry,
    bytes: textSize + rodataSize,
    symbols: { _estack: STACK_TOP },
    variables: program.variables ?? [],
    sections: [
      { name: ".text (JavaScript)", address: 0x400, size: textSize },
      { name: ".rodata", address: 0x10000, size: rodataSize },
      { name: ".data + .bss", address: RAM_BASE, size: program.dataEnd - RAM_BASE },
    ],
  };
}

function defaultSchedule(fn, ms) {
  if (ms > 0) {
    return setTimeout(fn, ms);
  }
  if (typeof MessageChannel === "function") {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      fn();
    };
    channel.port2.postMessage(0);
    return null;
  }
  return setTimeout(fn, 0);
}

class Session {
  constructor(engine, id, buildId, program) {
    this.engine = engine;
    this.id = id;
    this.buildId = buildId;
    this.program = program;
    this.state = "starting";
    this.history = [];
    this.lastId = 0;
    this.listeners = new Set();
    this.machine = null;
    this.halted = false; // the CPU no longer runs the program (main returned, or a fault handler loops)
    this.timer = null;
    this.registersOpen = false;
    this.watched = [];
    this.panelsReadAt = 0;
    this.waits = []; // requests that wait for the virtual time `atNs` (timePasses())
    this.changing = false; // a timed change is being made
    this.untoldSince = null; // since when messages of timed changes wait for the next ones
    /** The terminal's end of the UART0 link: its settings and what is on the wires, through MCU resets. */
    this.serialPort = new SerialPort();
  }

  // --- Messages -------------------------------------------------------------------

  broadcast(message) {
    const numbered = { id: ++this.lastId, ...message };
    this.history.push(numbered);
    if (this.history.length > MAX_HISTORY) {
      this.history.splice(0, this.history.length - MAX_HISTORY);
    }
    for (const listener of this.listeners) {
      listener.queue.push(numbered);
    }
    if (this.changing) {
      this.untoldSince ??= this.engine.clock();
    } else {
      this.tell();
    }
  }

  /** Delivers what was broadcast, also what waited for more (TELL_EVERY_MS), in its order. */
  tell() {
    this.untoldSince = null;
    this.listeners.forEach((listener) => this.flushSoon(listener));
  }

  /** Delivers queued messages after the current task (as a network stream would). */
  flushSoon(listener) {
    if (listener.scheduled) {
      return;
    }
    listener.scheduled = true;
    queueMicrotask(() => {
      listener.scheduled = false;
      const batch = listener.queue.splice(0);
      for (const message of batch) {
        if (!listener.closed) {
          listener.onMessage(message);
        }
      }
    });
  }

  connect(after, onMessage) {
    const listener = { onMessage, queue: [], scheduled: false, closed: false };
    const dropped = this.lastId - this.history.length;
    if (after < dropped) {
      listener.queue.push({ id: dropped, type: "messages-missed", count: dropped - after });
    }
    listener.queue.push(...this.history.slice(Math.max(0, after - dropped)));
    this.listeners.add(listener);
    this.flushSoon(listener);
    return () => {
      listener.closed = true;
      this.listeners.delete(listener);
    };
  }

  status(extra = {}) {
    this.broadcast({ type: "session-status", state: this.state, virtualTimeNs: String(Math.round(this.machine?.nowNs() ?? 0)), ...extra });
  }

  // --- Life cycle -----------------------------------------------------------------

  start(inputs, autoRun) {
    this.status();
    try {
      this.load();
    } catch (error) {
      this.state = "error";
      this.status({ message: `Execution engine failed to start: ${error.message}` });
      return;
    }
    this.state = "paused";
    this.status({ message: "Firmware loaded. CPU halted at reset." });
    this.readPanelsIfHalted();
    try {
      for (const [pin, level] of Object.entries(inputs.drives ?? {})) {
        this.drivePin(pin, String(level));
      }
      if (inputs.links !== undefined) {
        this.pinLinks(inputs.links);
      }
      if (inputs.i2c !== undefined) {
        this.i2cDevices(inputs.i2c);
      }
      if (inputs.distance !== undefined) {
        this.distanceSensors(inputs.distance);
      }
      for (const [pin, volts] of Object.entries(inputs.analog ?? {})) {
        this.analog(pin, volts === null ? null : Number(volts));
      }
      if (inputs.temperature !== undefined && inputs.temperature !== null) {
        this.temperature(Number(inputs.temperature));
      }
      if (inputs.serial !== undefined) {
        this.serial({ serial: "UART0", ...inputs.serial });
      }
    } catch (error) {
      this.status({ message: `Circuit inputs not applied: ${error.message}` });
    }
    if (autoRun) {
      this.run();
    }
  }

  /** A fresh MCU with the program loaded, at reset (also used by reset()). */
  load() {
    const machine = new Machine((event) => this.broadcast({ type: "simulator-event", event }));
    machine.serialPort = this.serialPort;
    const previous = this.machine;
    if (previous) {
      // External drivers stay connected through an MCU reset; time goes on.
      machine.timeBaseNs = previous.nowNs();
      machine.sequence = previous.sequence;
      this.serialPort.boardReset(previous.nowNs()); // a character the board was sending is cut off
      for (const [index, port] of previous.gpio.entries()) {
        machine.gpio[index].externalDriven = port.externalDriven;
        machine.gpio[index].externalLevel = port.externalLevel;
      }
      machine.setPinLinks(previous.linkGroups, { update: false }); // and so do pins joined through the circuit (resolved at power-on)
      machine.setI2cDevices(previous.i2cDevices, { update: false }); // and what is on the I2C bus
      machine.keepDistanceSensors(previous.distanceSensors);
      // So do the analog inputs and the die temperature (TM4C123ADC keeps them across Reset()).
      for (const [index, adc] of previous.adc.entries()) {
        adc.inputMillivolts.forEach((mv, channel) => machine.adc[index].setAnalogInputMillivolts(channel, mv));
        machine.adc[index].setDieTemperatureMillidegrees(adc.dieMillidegrees);
      }
    }
    this.machine = machine;
    machine.powerOn(previous ? "reset" : "power-on");
    const factory = new Function("$rt", this.program.code);
    const runtime = {
      memory: machine.memory,
      ops: machine.ops,
      lib: createLibrary(machine.memory),
      cpu: machine.cpu,
      service: () => machine.service(),
      enter: (exception) => machine.core.enter(exception),
      leave: (exception) => machine.core.leave(exception),
      wakes: () => machine.core.wakesFromSleep(),
      sliceDone: () => machine.sliceDone(),
      badCall: (address) => {
        throw new CpuFault(`call to address 0x${address.toString(16).toUpperCase().padStart(8, "0")}, where there is no function`, { exception: "HardFault", exceptionNumber: 3, cfsr: 0x00010000, hfsr: 0x40000000, bfar: null });
      },
      stackOverflow: (sp) => {
        throw new CpuFault(`stack overflow: the stack pointer reached 0x${sp.toString(16).toUpperCase()}, below the end of the global variables`, { exception: "HardFault", exceptionNumber: 3, cfsr: 0x00001000, hfsr: 0x40000000, bfar: null });
      },
    };
    const program = factory(runtime);
    machine.program = program;
    machine.positions = this.program.positions;
    program.count = machine.countBase;
    for (const { address, bytes } of this.program.rodata) {
      bytes.forEach((b, n) => machine.memory.w8(address + n, b));
    }
    this.generator = program.start();
    this.halted = false;
  }

  run() {
    if (this.state !== "paused") {
      return;
    }
    this.state = "running";
    this.status();
    this.wallStart = this.engine.clock();
    this.virtualStart = this.machine.nowNs();
    this.lastStatus = this.wallStart;
    this.sliceNs = 1_000_000;
    this.scheduleSlice(0);
  }

  scheduleSlice(ms) {
    const token = {};
    this.timer = token;
    this.engine.schedule(() => {
      if (this.timer === token) {
        this.slice();
      }
    }, ms);
  }

  /** Runs the CPU for one time slice, paced so that virtual time never gets ahead of wall time. */
  slice() {
    if (this.state !== "running") {
      return;
    }
    const wall = this.engine.clock();
    const machine = this.machine;
    const virtualNow = machine.nowNs();
    const allowed = this.virtualStart + (wall - this.wallStart) * 1e6; // real time
    const target = Math.min(allowed, virtualNow + this.sliceNs, ...this.waits.map(({ atNs }) => atNs));
    if (target > virtualNow) {
      if (this.halted) {
        machine.idleTo(target);
        machine.advance(); // the peripherals go on while the CPU stays in its fault handler
      } else {
        this.execute(machine.countAt(target));
      }
      machine.paused();
    }
    if (this.state !== "running") {
      this.endWaits();
      return;
    }
    this.endWaits(machine.nowNs());
    // Adapt the slice so each takes about SLICE_WALL_MS of the page's time.
    const spent = this.engine.clock() - wall;
    this.sliceNs = Math.max(100_000, Math.min(50_000_000, this.sliceNs * (spent > SLICE_WALL_MS ? 0.5 : spent < SLICE_WALL_MS / 2 ? 1.5 : 1)));
    const now = this.engine.clock();
    if ((this.registersOpen || this.watched.length) && now - this.panelsReadAt >= PANEL_SAMPLE_MS) {
      this.readPanels();
    }
    if (now - this.lastStatus >= STATUS_EVERY_MS) {
      this.lastStatus = now;
      const virtualElapsedMs = (machine.nowNs() - this.virtualStart) / 1e6;
      this.status({ realTimeFactor: Math.min(1, virtualElapsedMs / Math.max(1, now - this.wallStart)) });
    }
    // Caught up with real time: wait for the clock (at least 1 ms, so the page is not kept busy);
    // behind it: run the next slice as soon as the page is idle.
    const ahead = (machine.nowNs() - this.virtualStart) / 1e6 - (now - this.wallStart);
    this.scheduleSlice(ahead > -1 ? Math.min(Math.max(ahead, 1), 50) : 0);
  }

  execute(limit) {
    const program = this.machine.program;
    this.machine.setSlice(limit);
    try {
      while (program.count < limit) {
        const step = this.generator.next();
        if (step.done) {
          this.halted = true; // main returned: the startup code loops forever
          this.machine.idleTo(this.machine.nowNs());
          break;
        }
      }
    } catch (error) {
      this.halted = true;
      if (error instanceof CpuFault) {
        const d = error.details;
        const hex = (v) => (v === null || v === undefined ? null : `0x${(v >>> 0).toString(16).toUpperCase().padStart(8, "0")}`);
        this.machine.emit("cpu-fault", {
          source: "cpu",
          exception: d.exception,
          exceptionNumber: d.exceptionNumber,
          pc: "(not tracked offline)",
          cfsr: hex(d.cfsr),
          hfsr: hex(d.hfsr),
          bfar: d.bfar === null ? null : hex(d.bfar),
          detail: error.message,
          afterVirtualTimeNs: String(Math.round(this.machine.nowNs())),
        });
        return;
      }
      if (error instanceof RangeError) {
        this.machine.emit("cpu-fault", {
          source: "cpu", exception: "HardFault", exceptionNumber: 3, pc: "(not tracked offline)", cfsr: "0x00001000", hfsr: "0x40000000", bfar: null,
          detail: "stack overflow (recursion too deep)", afterVirtualTimeNs: String(Math.round(this.machine.nowNs())),
        });
        return;
      }
      this.state = "error";
      this.status({ message: `The offline engine failed: ${error.message}` });
    }
  }

  pause() {
    if (this.state === "running") {
      this.state = "paused";
      this.timer = null;
      this.endWaits();
      this.status();
      this.readPanelsIfHalted();
    }
  }

  reset() {
    const wasRunning = this.state === "running";
    this.pause();
    if (this.state !== "paused") {
      return;
    }
    this.load();
    this.broadcast({ type: "mcu-reset", virtualTimeNs: String(Math.round(this.machine.nowNs())) });
    if (wasRunning) {
      this.run();
    } else {
      this.status({ message: "MCU reset. CPU halted at reset." });
      this.readPanelsIfHalted();
    }
  }

  stop() {
    const previous = this.state;
    this.state = "stopped";
    this.timer = null;
    this.endWaits();
    if (previous !== "stopped") {
      this.status({ message: "Simulation stopped." });
    }
  }

  // --- Inputs ---------------------------------------------------------------------

  requireLive() {
    if (!this.machine || this.state === "stopped" || this.state === "error") {
      throw Object.assign(new Error("No running simulation"), { status: 409 });
    }
  }

  input(name, pressed) {
    const mapping = BOARD_INPUTS[name];
    if (!mapping) {
      throw Object.assign(new Error(`Unknown board input: ${name}`), { status: 400 });
    }
    this.requireLive();
    // LaunchPad switches short the pin to ground when pressed and leave it open when released.
    this.machine.gpio["ABCDEF".indexOf(mapping.port)].drive(mapping.pin, pressed ? false : null);
    this.broadcast({ type: "board-input", input: name, pressed, virtualTimeNs: String(Math.round(this.machine.nowNs())) });
  }

  drivePin(pinId, level, timed = false) {
    const match = /^P([A-F])([0-7])$/.exec(pinId);
    if (!match || !["low", "high", "release"].includes(level)) {
      throw Object.assign(new Error(`Invalid external drive: ${pinId}=${level}`), { status: 400 });
    }
    this.requireLive();
    this.machine.gpio["ABCDEF".indexOf(match[1])].drive(Number(match[2]), level === "release" ? null : level === "high");
    this.broadcast({ type: "external-drive", pin: pinId, level, ...(timed && { timed }), virtualTimeNs: String(Math.round(this.machine.nowNs())) });
  }

  /**
   * Resolves to { passed: true } once `ns` of virtual time have passed, to { passed: false } when the CPU is or gets halted
   * before that. With `changes`, a list of them is made then, and the next after another `ns`, each { pin, level } or
   * { links }; `made` says how many lists were. The page sends the contacts of a rotary encoder so: the firmware sees
   * them one after the other, just so far apart, however fast or slowly the simulation and the page are. The time slices
   * end there.
   */
  timePasses(ns, changes) {
    if (changes !== undefined && !areCircuitChanges(changes)) {
      throw Object.assign(new Error("changes must be lists of { pin, level } or { links }"), { status: 400 });
    }
    if (this.state !== "running") {
      return Promise.resolve({ passed: false, ...(changes && { made: 0 }) });
    }
    const every = Math.min(ns, MAX_WAIT_NS);
    return new Promise((resolve, reject) => {
      this.waits.push({ atNs: this.machine.nowNs() + every, every, changes, made: 0, resolve, reject });
    });
  }

  /** Ends the waits for a virtual time up to `nowNs`, or makes their next changes; without one, ends all of them, because time has stopped. */
  endWaits(nowNs = null) {
    for (const wait of this.waits.filter(({ atNs }) => nowNs === null || atNs <= nowNs + 1)) { // to a nanosecond: the CPU counts cycles
      const { every, changes, resolve, reject } = wait;
      try {
        if (changes && nowNs !== null) {
          this.changing = true;
          try {
            changes[wait.made].forEach(({ pin, level, links }) => (links !== undefined ? this.pinLinks(links) : this.drivePin(pin, level, true)));
          } finally {
            this.changing = false;
          }
          wait.made += 1;
          if (wait.made < changes.length) {
            wait.atNs = nowNs + every;
            continue;
          }
        }
        this.tell(); // before the answer
        resolve({ passed: nowNs !== null, ...(changes && { made: wait.made }) });
      } catch (error) {
        reject(error);
      }
      this.waits = this.waits.filter((other) => other !== wait);
    }
    if (this.untoldSince !== null && this.engine.clock() - this.untoldSince >= TELL_EVERY_MS) {
      this.tell();
    }
  }

  /**
   * Pins joined through the external circuit (a pressed keypad key joins a row and a
   * column pin): groups of two or more pin names, [["PE1", "PC5"]]; [] joins none.
   */
  pinLinks(groups) {
    const valid = Array.isArray(groups) && groups.length <= MAX_LINK_GROUPS && groups.every((group) => Array.isArray(group) && group.length >= 2
      && group.every((pin) => typeof pin === "string" && /^P[A-F][0-7]$/.test(pin)));
    const pins = valid ? groups.flat() : [];
    if (!valid || new Set(pins).size !== pins.length) {
      throw Object.assign(new Error(`Invalid pin links: ${JSON.stringify(groups)}`), { status: 400 });
    }
    this.requireLive();
    this.machine.setPinLinks(groups);
    this.broadcast({ type: "pin-links", links: groups, virtualTimeNs: String(Math.round(this.machine.nowNs())) });
  }

  /**
   * What the circuit has on the I2C bus: [{ id, address, powered, scl, sda, maxHz, fault }], `scl`
   * and `sda` the GPIOs each line reaches (Machine.setI2cDevices); [] is an empty bus.
   */
  i2cDevices(devices) {
    const pins = (list) => Array.isArray(list) && list.every((pin) => typeof pin === "string" && /^P[A-F][0-7]$/.test(pin));
    const valid = Array.isArray(devices) && devices.length <= MAX_I2C_DEVICES && devices.every((device) => typeof device?.id === "string"
      && Number.isInteger(device.address) && device.address >= 0 && device.address <= 0x7F && typeof device.powered === "boolean" && pins(device.scl) && pins(device.sda)
      && (device.maxHz === undefined || device.maxHz > 0) && (device.fault === undefined || typeof device.fault === "string"));
    if (!valid) {
      throw Object.assign(new Error(`Invalid I2C devices: ${JSON.stringify(devices)}`), { status: 400 });
    }
    this.requireLive();
    this.machine.setI2cDevices(devices);
    this.broadcast({ type: "i2c-devices", devices, virtualTimeNs: String(Math.round(this.machine.nowNs())) });
  }

  /**
   * The circuit's distance sensors: [{ id, trig, echo, powered, cm }], `trig` and `echo` the GPIOs that each pin
   * reaches, `cm` the distance, or null with nothing in range (Machine.setDistanceSensors); [] is none.
   */
  distanceSensors(sensors) {
    const pins = (list) => Array.isArray(list) && list.every((pin) => typeof pin === "string" && /^P[A-F][0-7]$/.test(pin));
    const valid = Array.isArray(sensors) && sensors.length <= MAX_DISTANCE_SENSORS && new Set(sensors.map((sensor) => sensor?.id)).size === sensors.length
      && sensors.every((sensor) => typeof sensor?.id === "string" && typeof sensor.powered === "boolean" && pins(sensor.trig) && pins(sensor.echo)
        && (sensor.cm === null || (sensor.cm >= SONAR.minCm && sensor.cm <= SONAR.maxCm)));
    if (!valid) {
      throw Object.assign(new Error(`Invalid distance sensors: ${JSON.stringify(sensors)}`), { status: 400 });
    }
    this.requireLive();
    this.machine.setDistanceSensors(sensors);
    this.broadcast({ type: "distance-sensors", sensors, virtualTimeNs: String(Math.round(this.machine.nowNs())) });
  }

  /**
   * The Serial terminal on UART0's link (the LaunchPad's USB port): { bytes }
   * sends characters to the board, as typed; { baud } sets the terminal's baud
   * rate (it is always 8N1, as the lab's PuTTY session).
   */
  serial({ serial, bytes, baud }) {
    if (serial !== "UART0") {
      throw Object.assign(new Error(`Unknown serial port: ${serial}`), { status: 400 });
    }
    const validBytes = bytes === undefined || (Array.isArray(bytes) && bytes.length <= 4096 && bytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 0xFF));
    const validBaud = baud === undefined || (Number.isFinite(baud) && baud >= 50 && baud <= 5_000_000);
    if (!validBytes || !validBaud) {
      throw Object.assign(new Error(`Invalid serial input: ${JSON.stringify({ bytes, baud })}`), { status: 400 });
    }
    this.requireLive();
    const virtualTimeNs = String(Math.round(this.machine.nowNs()));
    if (baud !== undefined) {
      this.serialPort.configure({ baud });
      this.broadcast({ type: "serial-settings", port: serial, baud, virtualTimeNs });
    }
    if (bytes?.length) {
      this.serialPort.send(this.machine.nowNs(), bytes);
      this.machine.uart.lineChanged();
      this.broadcast({ type: "serial-input", port: serial, bytes, virtualTimeNs });
    }
  }

  /** A voltage on an analog input pin (null: disconnected), seen by both ADCs. */
  analog(pinId, volts) {
    const channel = ANALOG_INPUTS[pinId];
    const valid = channel !== undefined && (volts === null || (Number.isFinite(volts) && volts >= ANALOG_LIMITS.minVolts && volts <= ANALOG_LIMITS.maxVolts));
    if (!valid) {
      throw Object.assign(new Error(`Invalid analog input: ${pinId}=${volts}`), { status: 400 });
    }
    this.requireLive();
    for (const adc of this.machine.adc) {
      adc.setAnalogInputMillivolts(channel, volts === null ? -1 : Math.round(volts * 1000));
    }
    this.broadcast({ type: "analog-input", pin: pinId, volts, virtualTimeNs: String(Math.round(this.machine.nowNs())) });
  }

  temperature(celsius) {
    if (!(Number.isFinite(celsius) && celsius >= ANALOG_LIMITS.minCelsius && celsius <= ANALOG_LIMITS.maxCelsius)) {
      throw Object.assign(new Error(`Invalid temperature: ${celsius}`), { status: 400 });
    }
    this.requireLive();
    for (const adc of this.machine.adc) {
      adc.setDieTemperatureMillidegrees(Math.round(celsius * 1000));
    }
    this.broadcast({ type: "die-temperature", celsius, virtualTimeNs: String(Math.round(this.machine.nowNs())) });
  }

  // --- Register and watch panels ------------------------------------------------------

  readPanelsIfHalted() {
    if (this.machine && this.state === "paused") {
      this.readPanels();
    }
  }

  /** Reads the panels' registers and variables between two slices, without side effects (as the server does). */
  readPanels() {
    this.panelsReadAt = this.engine.clock();
    const virtualTimeNs = String(Math.round(this.machine.nowNs()));
    const peek = (address) => this.machine.peekWord(address);
    if (this.registersOpen) {
      const gates = Object.fromEntries(Object.entries(GATES).map(([name, address]) => [name, peek(address)]));
      const setupAddresses = gpioSetupReads(gates);
      const setup = Object.fromEntries(setupAddresses.map((address) => [address, peek(address)]));
      const reads = registerReads(gates, setup);
      const rows = registerRows(gates, reads, Object.fromEntries(reads.map((read) => [read.address, peek(read.address)])));
      this.broadcast({ type: "registers", virtualTimeNs, rows: rows.map(({ text, value, known, reason }) => ({ text, value, known, reason })) });
    }
    if (this.watched.length) {
      const addresses = [...new Set(this.watched.flatMap(wordsOf))];
      const words = Object.fromEntries(addresses.map((address) => [address, peek(address)]));
      this.broadcast({ type: "watch", virtualTimeNs, values: this.watched.map((variable) => ({ key: variable.key, ...decodeVariable(variable, words) })) });
    }
  }
}
