/*
 * TM4C123 Simulator — browser application controller.
 *
 * Responsibilities (each in its own module):
 *   - simulation session: compile/run/reset via the local orchestrator,
 *     event stream from Renode                               (this file)
 *   - board/pin projection of simulator events               (board-state.js)
 *   - circuit editing, undo/redo, diagram.json               (workspace/*.js)
 *   - logic-level evaluation of wired external parts          (workspace/netlist.js)
 *
 * The browser never decides hardware state: LEDs, pin values, and timing
 * come from Renode events. External parts only translate wiring into pin
 * drives that are applied through the real GPIO model.
 */
import { BOARD_LEDS, applyEvent, createBoardState, describePin, formatVirtualTime, timerName } from "./board-state.js";
import { BOARD_PART } from "./board/launchpad.js";
import { CATALOG, COMMON_KINDS, ENCODER_DETENTS, ENCODER_QUARTERS, JOYSTICK_AXES, KEYPAD_KEYS, LED_COLORS, LIBRARY, LIBRARY_CATEGORIES, LUX_LIMITS, RESISTOR_VALUES, STICK_WAYS, TMP36_LIMITS, dipStates, encoderContacts, formatLux, formatOhms, motorText, parseOhms, resistorBands, stickPosition } from "./workspace/parts.js";
import { Workspace } from "./workspace/canvas.js";
import { History, WIRE_COLORS, commands, createDiagram, findPart, parseDiagram, serializeDiagram, splitEndpoint } from "./workspace/diagram.js";
import { NO_RESISTOR, buildNets, compileBuzzers, compileChannels, compileDistanceSensors, compileDrives, compileLights, compileServos, evaluateCircuit } from "./workspace/netlist.js";
import { litShares, seenBrightness } from "./workspace/brightness.js";
import { LogicCapture } from "./workspace/logic-capture.js";
import { LogicView, formatSpan } from "./workspace/logic-view.js";
import { MotorMotion } from "./workspace/motor.js";
import { ServoMotion, describeServo } from "./workspace/servo.js";
import { SONAR, describeDistanceSensor, distanceOf, formatDistance } from "./workspace/distance-sensor.js";
import { BuzzerTones, describeBuzzer } from "./workspace/buzzer.js";
import { BuzzerSound, DEFAULT_VOLUME } from "./buzzer-sound.js";
import { Persistence, SEEN_SHARE } from "./workspace/multiplex.js";
import { TimerSignals } from "./workspace/timer-signals.js";
import { canCheckWiring, checkWiring } from "./workspace/check-wiring.js";
import { RunEvidence } from "./workspace/run-evidence.js";
import { I2C_LCD_ADDRESSES, I2cLcdSimulation, LcdSimulation, bindI2cLcd, bindLcd, contrastOf, formatI2cAddress, parseI2cAddress } from "./workspace/lcd.js";
import { ADC_FULL_SCALE_VOLTS, describeAnalogInput, evaluateAnalog, potPosition } from "./workspace/analog.js";
import { LatestSender } from "./latest-sender.js";
import { UNSUPPORTED_EVENTS, UnsupportedHardware, explainUndeclared } from "./unsupported.js";
import { DraftStore, EARLIER_LIMIT, browserStorage, compareWork, withEarlierWork } from "./draft-store.js";
import { checkFiles, fileNames, projectKey } from "./project-files.js";
import { describeLocation, groupDiagnostics, isNavigable, lineMarks, nextProblem, problemRange, summarize } from "./diagnostics.js";
import { CATEGORIES, ConsoleLog, DEFAULT_FILTER, consoleRows } from "./console-log.js";
import { createShell, isTyping } from "./layout.js";
import { groupByLab, startingExample } from "./example-list.js";
import { highlightHtml } from "./c-highlight.js";
import { REGISTERS } from "./registers.js";
import { MAX_WATCHED, watchStatus } from "./watch.js";
import { TerminalScreen, formatBaud, keyBytes, settingsMismatch, textBytes } from "./serial-terminal.js";

const CAPABILITIES = [
  { name: "C and assembly compiled in this browser", status: "verified" },
  { name: "Runs entirely in this tab", status: "verified" },
  { name: "Timing estimated from GCC -O0 code, not cycle-accurate", status: "unverified" },
  { name: "SYSCTL clock gating (GPIO, timers, ADC)", status: "verified" },
  { name: "GPIO A–F: DIR / DEN / masked DATA", status: "verified" },
  { name: "Pull-up / pull-down, open drain", status: "verified" },
  { name: "PF0 GPIOLOCK / GPIOCR commit", status: "verified" },
  { name: "GPIO edge interrupts → NVIC → ISR", status: "verified" },
  { name: "Bus fault: unclocked / reserved access", status: "verified" },
  { name: "On-board RGB LED, SW1/SW2", status: "verified" },
  { name: "Wired external LED / resistor / pushbutton (logic level)", status: "verified" },
  { name: "PLL / RCC / RCC2 system clock (16–80 MHz)", status: "verified" },
  { name: "SysTick interrupt and COUNTFLAG at the core clock", status: "verified" },
  { name: "GPTM 16/32-bit periodic timers + IRQs", status: "verified" },
  { name: "GPTM PWM mode on the timers' pins", status: "verified" },
  { name: "CMSIS-style TM4C123.h + SystemInit (50 MHz)", status: "verified" },
  { name: "ADC0/ADC1 SS3, temperature sensor, potentiometer", status: "verified" },
  { name: "QEI0/QEI1 encoder position, direction and speed", status: "verified" },
  { name: "LCD1602 (HD44780) in the workspace", status: "verified" },
  { name: "UART0 / serial terminal", status: "missing" },
  { name: "Logic analyzer: HIGH and LOW over simulated time", status: "verified" },
];

const STATUS_LABELS = {
  verified: "Implemented & tested",
  unverified: "Engine-provided, not yet verified",
  missing: "Not implemented yet",
};

/** GPIOs whose live state is shown when a board component is selected. */
const COMPONENT_PINS = {
  D1: ["PF1", "PF2", "PF3"],
  SW1: ["PF4"],
  SW2: ["PF0"],
  R9: ["PD0", "PB6"],
  R10: ["PD1", "PB7"],
};

const $ = (selector) => document.querySelector(selector);

const elements = {
  exampleSelect: $("#exampleSelect"),
  exampleSummary: $("#exampleSummary"),
  compileButton: $("#compileButton"),
  runButton: $("#runButton"),
  pauseButton: $("#pauseButton"),
  resetButton: $("#resetButton"),
  stopButton: $("#stopButton"),
  editor: $("#codeEditor"),
  fileTabs: $("#fileTabs"),
  fileTabTemplate: $("#fileTabTemplate"),
  addFileButton: $("#addFileButton"),
  removeFileButton: $("#removeFileButton"),
  lineNumbers: $("#lineNumbers"),
  editorHighlight: $("#editorHighlight"),
  codeHighlight: $("#codeHighlight"),
  cursorPosition: $("#cursorPosition"),
  editorStatus: $("#editorStatus"),
  draftStatus: $("#draftStatus"),
  simulationStatus: $("#simulationStatus"),
  stateIndicator: $("#stateIndicator"),
  virtualTime: $("#virtualTime"),
  footerStatus: $("#footerStatus"),
  toolchainInfo: $("#toolchainInfo"),
  canvas: $("#circuitCanvas"),
  tooltip: $("#pinTooltip"),
  faultBadge: $("#faultBadge"),
  pinTable: $("#pinTable"),
  registerSection: $("#registerSection"),
  registerTable: $("#registerTable"),
  registerStatus: $("#registerStatus"),
  watchSection: $("#watchSection"),
  watchAdd: $("#watchAdd"),
  watchStatus: $("#watchStatus"),
  watchTable: $("#watchTable"),
  elfInfo: $("#elfInfo"),
  capabilityList: $("#capabilityList"),
  selectionPanel: $("#selectionPanel"),
  wiringCheck: $("#wiringCheck"),
  zoomInButton: $("#zoomInButton"),
  zoomOutButton: $("#zoomOutButton"),
  fitButton: $("#fitButton"),
  zoomValue: $("#zoomValue"),
  gridToggle: $("#gridToggle"),
  snapToggle: $("#snapToggle"),
  undoButton: $("#undoButton"),
  redoButton: $("#redoButton"),
  rotateButton: $("#rotateButton"),
  duplicateButton: $("#duplicateButton"),
  deleteButton: $("#deleteButton"),
  addPartButton: $("#addPartButton"),
  partLibrary: $("#partLibrary"),
  saveDiagramButton: $("#saveDiagramButton"),
  loadDiagramButton: $("#loadDiagramButton"),
  loadDiagramInput: $("#loadDiagramInput"),
  workspaceMessage: $("#workspaceMessage"),
  consoleTabs: document.querySelectorAll(".console-tab"),
  consoleOutput: $("#consoleOutput"),
  problemsOutput: $("#problemsOutput"),
  eventsOutput: $("#eventsOutput"),
  problemCount: $("#problemCount"),
  consoleErrorCount: $("#consoleErrorCount"),
  consoleTools: $("#consoleTools"),
  consoleCategory: $("#consoleCategory"),
  consoleFilter: $("#consoleFilter"),
  consoleSummary: $("#consoleSummary"),
  eventCount: $("#eventCount"),
  clearConsoleButton: $("#clearConsoleButton"),
  consolePanel: $("#consolePanel"),
  consoleToggle: $("#consoleToggle"),
  consolePreview: $("#consolePreview"),
  serialTab: $("#serialTab"),
  serialUnread: $("#serialUnread"),
  serialTools: $("#serialTools"),
  serialStatus: $("#serialStatus"),
  serialBaud: $("#serialBaud"),
  serialEcho: $("#serialEcho"),
  serialPanel: $("#serialPanel"),
  analyzerTab: $("#analyzerTab"),
  analyzerTools: $("#analyzerTools"),
  analyzerStatus: $("#analyzerStatus"),
  analyzerPause: $("#analyzerPause"),
  analyzerZoomOut: $("#analyzerZoomOut"),
  analyzerZoomIn: $("#analyzerZoomIn"),
  analyzerScale: $("#analyzerScale"),
  analyzerFit: $("#analyzerFit"),
  analyzerPanel: $("#analyzerPanel"),
  analyzerHint: $("#analyzerHint"),
  analyzerCanvas: $("#analyzerCanvas"),
  serialScreen: $("#serialScreen"),
  serialInput: $("#serialInput"),
  workspacePane: $(".workspace"),
  splitter: $("#splitter"),
  simulatorPanel: $(".simulator-panel"),
  inspectorToggle: $("#inspectorToggle"),
  helpPanel: $("#helpPanel"),
  helpButton: $("#helpButton"),
  helpClose: $("#helpClose"),
  runHint: $("#runHint"),
  canvasHint: $("#canvasHint"),
  exampleAbout: $("#exampleAbout"),
  aboutToggle: $("#aboutToggle"),
};

// Layout: split, output panel, inspector, help, first-run hint (see layout.js).
const shell = createShell({
  workspace: elements.workspacePane,
  splitter: elements.splitter,
  simulatorPanel: elements.simulatorPanel,
  inspectorToggle: elements.inspectorToggle,
  consolePanel: elements.consolePanel,
  consoleToggle: elements.consoleToggle,
  helpPanel: elements.helpPanel,
  helpButton: elements.helpButton,
  helpClose: elements.helpClose,
  runHint: elements.runHint,
  runButton: elements.runButton,
}, browserStorage(), { resizeCanvas: (change) => workspace.keepView(change) });

/** UI state. `session.state` mirrors the orchestrator: none | starting | paused | running | stopped | error. */
/** The Serial terminal's settings, kept in the browser: the baud rate (always 8N1, as the lab's PuTTY session) and local echo. */
const SERIAL_PREFS_KEY = "tm4c123-simulator:serial";
const BAUD_RATES = Object.freeze([1200, 2400, 4800, 9600, 14400, 19200, 38400, 57600, 115200, 230400, 460800, 921600]);

function readSerialPrefs() {
  try {
    const prefs = JSON.parse(browserStorage()?.getItem(SERIAL_PREFS_KEY) ?? "{}");
    return { baud: BAUD_RATES.includes(prefs?.baud) ? prefs.baud : 115_200, echo: prefs?.echo === true };
  } catch {
    return { baud: 115_200, echo: false }; // storage blocked or unreadable: the defaults, not remembered
  }
}

/** How loud the buzzers play on this computer (0 to 100) and whether they are muted, kept in the browser. */
const SOUND_PREFS_KEY = "tm4c123-simulator:sound";

function readSoundPrefs() {
  try {
    const prefs = JSON.parse(browserStorage()?.getItem(SOUND_PREFS_KEY) ?? "{}");
    return { volume: prefs?.volume >= 0 && prefs.volume <= 100 ? prefs.volume : DEFAULT_VOLUME, muted: prefs?.muted === true };
  } catch {
    return { volume: DEFAULT_VOLUME, muted: false }; // storage blocked or unreadable: the defaults, not remembered
  }
}

const state = {
  sound: readSoundPrefs(),
  registers: null, // the last "registers" message of this run
  watch: { keys: [], message: null, accepted: null }, // watched variables (watch.js), their last values, and the keys this run reads
  examples: [],
  build: null,
  busy: null,
  session: newSession("none"),
  board: createBoardState(),
  realTimeFactor: null,
  eventCount: 0,
  /** External pushbuttons and on-board switches currently held. */
  pressed: new Set(),
  /** Last evaluation of the wired circuit. */
  circuit: { leds: {}, lights: {}, boardInputs: {}, links: [], errors: [] },
  /** The pins on a timer's PWM signal now: { PF2: { duty, periodNs, source, high, low } } (TimerSignals.now()). */
  pwm: {},
  /** "Check wiring" of a part: { id, shown } (the last result, serialized), or null. */
  wiringCheck: null,
  /** What this run showed about the pins the program uses, for "Check wiring". */
  evidence: new RunEvidence(),
  /** External drives currently applied to the simulator, by GPIO name. */
  appliedDrives: new Map(),
  /** HD44780 simulations for the LCD1602 parts, by part id (live sessions only). `rewired`: the wiring changed since the program started. */
  lcds: new Map(),
  /** Whether the simulator has I2C0 (the browser edition), and the devices on its bus that it was told (JSON). */
  i2c: { supported: false, applied: "[]" },
  /**
   * Whether the simulator has distance sensors (the browser edition), those it was told (JSON), what is wrong at a wire of
   * each (id -> problem or null), and the last event of each result in this run (id -> { measured, short, early }).
   */
  distance: { supported: false, applied: "[]", problems: {}, reports: new Map() },
  /** Last analog evaluation (potentiometers, joysticks, sensors) and the voltages applied to the simulator. */
  analog: { pots: {}, supplies: {}, inputs: {}, errors: [], notes: [] },
  appliedAnalog: new Map(),
  /** The potentiometer whose slider is being dragged, and where it is ({ id, position }), or null. Stored on release. */
  turningPot: null,
  /** A photoresistor's light (lux) or a TMP36's temperature (°C) while its slider is dragged ({ id, value }), or null. */
  turningSensor: null,
  /** The joystick being tilted, and where its stick is ({ id, x, y }), or null: it springs back when it is let go. */
  tiltedStick: null,
  /** The joystick whose button is held with the inspector's Press SW, or null. */
  panelPress: null,
  /**
   * How far each rotary encoder is turned in this run, clockwise positive: { steps, ahead, quarter, turning, circuit }.
   * The knob is drawn at `steps`. The contacts are at `quarter` (in quarter steps) and follow: `ahead` has the steps
   * they still have to make, 1 or -1 each, in the order the knob made them (turnContacts()). While the simulation makes
   * some contact changes, `circuit` is the diagram that they were worked out for, else null.
   */
  encoders: new Map(),
  /** The pin groups joined through held keypad keys that the simulator has (JSON of state.circuit.links). */
  appliedLinks: "[]",
  /**
   * The Serial terminal (browser edition): whether the simulator has one, the board's UART0 settings (its last
   * uart-configured event, null while UART0 is off), the screen, and whether the tab was opened for this run.
   */
  serial: { supported: false, board: null, screen: new TerminalScreen(), opened: false, ...readSerialPrefs() },
  /** Die temperature for the ADC's internal sensor (°C). */
  dieCelsius: 25,
  /** The project's code files in tab order ({ name, text }). The open file's current text is in the editor: use currentFiles(). */
  files: [{ name: "main.c", text: "" }],
  /** The name of the file open in the editor. */
  openFile: "main.c",
  /**
   * The example the work started from: its id, unedited code (projectKey), and
   * circuit (serialized). Student edits are whatever differs from it.
   */
  baseline: { exampleId: null, source: projectKey([{ name: "main.c", text: "" }]), diagramText: serializeDiagram(createDiagram({ author: "" })) },
  /**
   * The current circuit as loaded from a diagram file (serialized), so loading another file over it does not
   * ask; null once any other load (example switch, restore) replaces the circuit.
   */
  importedCircuit: null,
  /** Problems of the last build (diagnostics with their notes) and the code they were reported for (projectKey). */
  problems: { list: [], source: null },
  /** The editor line marked for the problem last navigated to: { line, severity }, or null. */
  problemLine: null,
};

// Drafts of the student's work in this browser (see draft-store.js).
const drafts = new DraftStore(browserStorage());
const restored = drafts.read((text) => parseDiagram(text, CATALOG));
const history = new History(restored.diagram ?? createDiagram({ author: "" }));
// Analog sources of the restored circuit, for the pin table before anything runs (nothing is sent).
state.analog = evaluateAnalog(history.diagram, CATALOG);

// ---------------------------------------------------------------------------
// Console
// ---------------------------------------------------------------------------

/** The compiler's output as lines for a console message's details (at most 200), or null. */
function compilerOutput(text) {
  const lines = (text ?? "").split(/\r?\n/).filter(Boolean);
  return lines.length ? lines.slice(0, 200) : null;
}

/** Rows the console shows at most (the newest); the log itself keeps more (console-log.js). */
const CONSOLE_ROWS = 400;
const consoleLog = new ConsoleLog();
const consoleView = { filter: { ...DEFAULT_FILTER, levels: new Set(DEFAULT_FILTER.levels) }, scheduled: false };

/**
 * Adds a console message. `options`: { category (a CATEGORIES key; default
 * "system"), key (what it is about, e.g. a pin), details (extra lines, shown
 * folded under the message) }. Rendering waits for the next frame, so bursts
 * of simulator events cost one update.
 */
function log(message, level = "info", virtualTimeNs, options = {}) {
  const entry = consoleLog.add({ level, message, time: virtualTimeNs, category: options.category ?? "system", key: options.key ?? null, details: options.details ?? null, detailsLabel: options.detailsLabel ?? null, place: options.place ?? null });
  if (level === "error" && !shell.consoleOpen) {
    selectConsoleTab("console"); // errors are never left folded away: open at the newest message
  }
  scheduleConsole();
  return entry;
}

function scheduleConsole() {
  if (!consoleView.scheduled) {
    consoleView.scheduled = true;
    requestAnimationFrame(() => {
      consoleView.scheduled = false;
      renderConsole();
    });
  }
}

/**
 * Brings the console up to date: rows are updated in place by key (a growing
 * row keeps its element), and the view stays at the bottom only if it was
 * there, so reading older messages is not interrupted.
 */
function renderConsole() {
  const errorsSoFar = consoleLog.errorCount;
  elements.consoleErrorCount.hidden = errorsSoFar === 0;
  elements.consoleErrorCount.textContent = String(errorsSoFar);
  // The folded panel shows the newest message.
  const newest = consoleLog.entries.at(-1);
  elements.consolePreview.textContent = newest ? newest.message : "";
  elements.consolePreview.dataset.level = newest?.level ?? "";
  const output = elements.consoleOutput;
  if (output.hidden) {
    return; // rendered when the Console tab is shown
  }
  const atBottom = output.scrollHeight - output.scrollTop - output.clientHeight < 24;
  const { rows, hidden, truncated } = consoleRows(consoleLog.entries, consoleView.filter, CONSOLE_ROWS);
  const existing = new Map([...output.children].map((node) => [node.dataset.key, node]));
  const keys = new Set(rows.map((row) => row.key));
  for (const [key, node] of existing) {
    if (!keys.has(key)) {
      node.remove();
    }
  }
  let previous = null;
  for (const row of rows) {
    const signature = `${row.count}|${row.time}|${row.message}|${row.detailsLabel}`;
    let node = existing.get(row.key);
    if (!node) {
      node = document.createElement("div");
      node.className = "console-line";
      node.dataset.key = row.key;
    }
    if (node.dataset.signature !== signature) {
      fillConsoleRow(node, row);
      node.dataset.signature = signature;
    }
    const position = previous ? previous.nextSibling : output.firstChild;
    if (node !== position) {
      output.insertBefore(node, position);
    }
    previous = node;
  }
  const notes = [];
  if (hidden) {
    notes.push(`${hidden} hidden by filters`);
  }
  if (truncated || consoleLog.dropped) {
    notes.push(`${truncated + consoleLog.dropped} older not shown`);
  }
  elements.consoleSummary.textContent = notes.join(" · ");
  elements.consoleSummary.title = notes.length ? `${notes.join("; ")}. Errors are always shown.` : "Errors are always shown.";
  if (atBottom) {
    output.scrollTop = output.scrollHeight;
  }
}

function fillConsoleRow(node, row) {
  node.dataset.level = row.level;
  node.dataset.category = row.category;
  const time = document.createElement("span");
  time.className = "console-time";
  time.textContent = row.time === undefined ? "" : formatVirtualTime(row.time);
  const badge = document.createElement("span");
  badge.className = `console-level ${row.level}`;
  badge.textContent = row.level.toUpperCase();
  const text = document.createElement("div");
  text.className = "console-text";
  const message = document.createElement("span");
  message.className = "console-message";
  message.textContent = row.message;
  text.append(message);
  if (row.count > 1 && !row.grouped) {
    const count = document.createElement("span");
    count.className = "console-count";
    count.title = `Repeated ${row.count} times`;
    count.textContent = `×${row.count}`;
    text.append(count);
  }
  if (row.place) {
    // The file may have been removed or renamed since that build.
    const known = isNavigable(row.place, state.files.map((file) => file.name));
    const place = document.createElement(known ? "button" : "span");
    place.className = "console-place";
    place.textContent = describeLocation(row.place);
    if (known) {
      place.type = "button";
      place.title = `Go to ${describeLocation(row.place)}`;
      place.addEventListener("click", () => goToProblem({ ...row.place, column: null, severity: row.level }));
    }
    text.append(" ", place);
  }
  if (row.details?.length) {
    const details = document.createElement("details");
    details.className = "console-details";
    details.open = node.querySelector("details")?.open ?? false; // a row that grows stays as the reader left it
    const summary = document.createElement("summary");
    summary.textContent = row.detailsLabel ?? `Compiler output (${row.details.length} line${row.details.length === 1 ? "" : "s"})`;
    const pre = document.createElement("pre");
    pre.textContent = row.details.join("\n");
    details.append(summary, pre);
    text.append(details);
  }
  node.replaceChildren(time, badge, text);
}

function setConsoleFilter(changes) {
  Object.assign(consoleView.filter, changes);
  for (const chip of elements.consoleTools.querySelectorAll("[data-view]")) {
    chip.setAttribute("aria-pressed", String(chip.dataset.view === consoleView.filter.view));
  }
  for (const chip of elements.consoleTools.querySelectorAll("[data-level]")) {
    chip.setAttribute("aria-pressed", String(consoleView.filter.levels.has(chip.dataset.level)));
  }
  renderConsole();
}

function recordEvent(message) {
  state.eventCount += 1;
  elements.eventCount.textContent = String(state.eventCount);
  const line = document.createElement("div");
  line.className = "event-line";
  line.textContent = JSON.stringify(message);
  elements.eventsOutput.append(line);
  while (elements.eventsOutput.childElementCount > 2_000) {
    elements.eventsOutput.firstElementChild.remove();
  }
}

/**
 * Lists a build's problems (errors and warnings, each followed by its notes)
 * and marks their lines in the editor gutter. `source` is the code they were
 * reported for (projectKey). Text from the compiler is only ever set as text.
 */
function showProblems(diagnostics, errorText, source = null) {
  const problems = groupDiagnostics(explainUndeclared(diagnostics));
  state.problems = { list: problems, source };
  elements.problemsOutput.replaceChildren();
  elements.problemCount.textContent = String(problems.length + (errorText && !problems.length ? 1 : 0));
  for (const problem of problems) {
    elements.problemsOutput.append(problemRow(problem), ...problem.notes.map((note) => problemRow(note, true)));
  }
  if (errorText && !problems.length) {
    const row = document.createElement("div");
    row.className = "problem-row error";
    row.textContent = errorText;
    elements.problemsOutput.append(row);
  }
  markProblemLine(null);
  updateLineNumbers();
}

/** One row of the Problems list: a button that goes to the code when the problem has a line in one of the project's files. */
function problemRow(diagnostic, note = false) {
  const navigable = isNavigable(diagnostic, state.files.map((file) => file.name));
  const row = document.createElement(navigable ? "button" : "div");
  row.className = `problem-row ${diagnostic.severity}${note ? " note" : ""}${navigable ? "" : " no-location"}`;
  if (navigable) {
    row.type = "button";
    row.title = `Go to ${describeLocation(diagnostic)} (F8: next problem)`;
    row.addEventListener("click", () => goToProblem(diagnostic));
  } else {
    row.title = "No source line: the tool did not report one";
  }
  const parts = [
    ["problem-location", describeLocation(diagnostic)],
    ["problem-severity", `${diagnostic.severity}:`],
    ["problem-message", diagnostic.message],
  ];
  parts.forEach(([className, text], index) => {
    const span = document.createElement("span");
    span.className = className;
    span.textContent = text;
    row.append(...(index ? [" ", span] : [span]));
  });
  return row;
}

/** Opens the problem's file, selects its code (the identifier or symbol at its column), marks its line, and scrolls it into view. */
function goToProblem(diagnostic) {
  if (!state.files.some((file) => file.name === diagnostic.file)) {
    return; // removed since that build
  }
  openFile(diagnostic.file);
  const { start, end, line } = problemRange(elements.editor.value, diagnostic.line, diagnostic.column);
  elements.editor.focus();
  elements.editor.setSelectionRange(start, end);
  scrollEditorToLine(line);
  markProblemLine({ line, severity: diagnostic.severity });
  updateCursorPosition();
}

function editorLineHeight() {
  return parseFloat(getComputedStyle(elements.editor).lineHeight) || 20;
}

/** Scrolls the editor so `line` is in view, a third of the way down, unless it already is. */
function scrollEditorToLine(line) {
  const height = editorLineHeight();
  const padding = parseFloat(getComputedStyle(elements.editor).paddingTop) || 0;
  const top = padding + (line - 1) * height;
  const editor = elements.editor;
  if (top < editor.scrollTop || top + height > editor.scrollTop + editor.clientHeight) {
    editor.scrollTop = Math.max(0, top - editor.clientHeight / 3);
  }
}

/** Highlights one editor line for a problem ({ line, severity }), or clears the highlight (null). */
function markProblemLine(mark) {
  state.problemLine = mark;
  positionProblemLine();
}

function positionProblemLine() {
  const band = elements.editorHighlight;
  const mark = state.problemLine;
  band.hidden = !mark;
  if (!mark) {
    return;
  }
  const editor = elements.editor;
  const height = editorLineHeight();
  const padding = parseFloat(getComputedStyle(editor).paddingTop) || 0;
  band.dataset.severity = mark.severity;
  band.style.left = `${editor.offsetLeft}px`;
  band.style.width = `${editor.clientWidth}px`;
  band.style.height = `${height}px`;
  band.style.top = `${editor.offsetTop + padding + (mark.line - 1) * height - editor.scrollTop}px`;
}

/** The editor line the cursor is on (1-based). */
function cursorLine() {
  return elements.editor.value.slice(0, elements.editor.selectionStart).split("\n").length;
}

function selectConsoleTab(name) {
  shell.setConsole(true);
  elements.consoleTabs.forEach((tab) => {
    const active = tab.dataset.console === name;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", String(active));
  });
  elements.consoleOutput.hidden = name !== "console";
  elements.consoleTools.hidden = name !== "console";
  elements.problemsOutput.hidden = name !== "problems";
  elements.eventsOutput.hidden = name !== "events";
  elements.serialPanel.hidden = name !== "serial";
  elements.serialTools.hidden = name !== "serial";
  elements.analyzerPanel.hidden = name !== "analyzer";
  elements.analyzerTools.hidden = name !== "analyzer";
  elements.clearConsoleButton.title = name === "serial" ? "Clear the terminal screen" : name === "analyzer" ? "Clear the recorded signals" : "Clear the console and the events";
  consoleTab = name;
  if (name === "analyzer") {
    renderAnalyzer();
    logicView.draw({ now: true });
  }
  if (name === "serial") {
    elements.serialUnread.hidden = true;
    renderSerialScreen();
    elements.serialScreen.scrollTop = elements.serialScreen.scrollHeight;
  }
  if (name === "console") {
    renderConsole();
    elements.consoleOutput.scrollTop = elements.consoleOutput.scrollHeight;
  }
}

function workspaceMessage(text, level = "info") {
  elements.workspaceMessage.textContent = text;
  elements.workspaceMessage.title = text ?? ""; // the whole text, when two lines in the toolbar cut it short
  elements.workspaceMessage.dataset.level = level;
}

/** What a student should read on opening the page; the Run hint would cover it. */
function openingMessage(text) {
  shell.hideRunHint();
  workspaceMessage(text);
  log(text, "warning", undefined, { category: "workspace" });
}

// ---------------------------------------------------------------------------
// Code files
// ---------------------------------------------------------------------------

/** Where the student was in each file not open now: name -> { start, end, scrollTop, scrollLeft }. */
const fileViews = new Map();

/** The project's files as they are now. */
function currentFiles() {
  return state.files.map((file) => (file.name === state.openFile ? { name: file.name, text: elements.editor.value } : file));
}

/** Replaces the project (an example, or restored work) and opens its first file. */
function setFiles(files) {
  state.files = files.map(({ name, text }) => ({ name, text }));
  fileViews.clear();
  // Loaded code starts with the cursor at its end and the top of the file in view.
  const [{ name: first, text }] = state.files;
  fileViews.set(first, { start: text.length, end: text.length, scrollTop: 0, scrollLeft: 0 });
  showFile(first);
}

/** Opens another file of the project; the open one keeps its edits, selection, and scroll position. */
function openFile(name) {
  if (name === state.openFile) {
    return;
  }
  const { selectionStart: start, selectionEnd: end, scrollTop, scrollLeft } = elements.editor;
  fileViews.set(state.openFile, { start, end, scrollTop, scrollLeft });
  state.files = currentFiles();
  showFile(name);
}

/** Puts a file of `state.files` in the editor. */
function showFile(name) {
  state.openFile = name;
  const { editor } = elements;
  const view = fileViews.get(name) ?? { start: 0, end: 0, scrollTop: 0, scrollLeft: 0 };
  editor.value = state.files.find((file) => file.name === name).text;
  editor.setAttribute("aria-label", `Firmware source code (${name})`);
  markProblemLine(null);
  updateLineNumbers();
  editor.setSelectionRange(view.start, view.end);
  editor.scrollTop = view.scrollTop;
  editor.scrollLeft = view.scrollLeft;
  elements.lineNumbers.scrollTop = editor.scrollTop; // with the editor, not at its next scroll event
  syncCodeColours();
  updateCursorPosition();
  renderFileTabs();
}

function renderFileTabs() {
  elements.fileTabs.replaceChildren(...state.files.map(({ name }) => {
    const tab = elements.fileTabTemplate.content.firstElementChild.cloneNode(true);
    const open = name === state.openFile;
    tab.dataset.file = name;
    tab.setAttribute("aria-selected", String(open));
    tab.tabIndex = open ? 0 : -1;
    tab.querySelector("span").textContent = name;
    return tab;
  }));
  elements.fileTabs.querySelector("[aria-selected=true]").scrollIntoView({ block: "nearest", inline: "nearest" });
  elements.removeFileButton.hidden = state.files.length < 2;
  elements.removeFileButton.title = `Remove ${state.openFile} from the project`;
}

/** After files were added or removed: the code counts as edited, like typing. */
function filesChanged() {
  updateEditorStatus();
  saveSourceDraft();
  elements.editor.focus();
}

function addFile() {
  const ask = "Name of the new file (.c, .h or .s), for example lcd.c:";
  let name = window.prompt(ask, "")?.trim();
  while (name) {
    const files = [...currentFiles(), { name, text: "" }];
    const problem = checkFiles(files);
    if (!problem) {
      state.files = files;
      openFile(name);
      filesChanged();
      return;
    }
    name = window.prompt(`${problem}\n\n${ask}`, name)?.trim();
  }
}

function removeOpenFile() {
  const name = state.openFile;
  if (elements.editor.value.trim() && !window.confirm(`Remove ${name} from the project?\n\nIts code is deleted and this cannot be undone.`)) {
    return;
  }
  const index = state.files.findIndex((file) => file.name === name);
  state.files = state.files.filter((file) => file.name !== name);
  fileViews.delete(name);
  showFile(state.files[Math.max(0, index - 1)].name);
  filesChanged();
}

// ---------------------------------------------------------------------------
// Editor
// ---------------------------------------------------------------------------

/**
 * Line numbers, with the lines of the last build's problems marked (hover for
 * the messages). Once the code changes the marks are dimmed: lines may have
 * moved since that build.
 */
function updateLineNumbers() {
  renderCodeColours();
  const count = elements.editor.value.split("\n").length;
  const marks = lineMarks(state.problems.list, state.openFile);
  const stale = state.problems.source !== null && state.problems.source !== projectKey(currentFiles());
  const fragment = document.createDocumentFragment();
  for (let line = 1; line <= count; line++) {
    const mark = marks.get(line);
    const separator = line < count ? "\n" : "";
    if (!mark) {
      fragment.append(`${line}${separator}`);
      continue;
    }
    const span = document.createElement("span");
    span.className = `gutter-mark ${mark.severity}${stale ? " stale" : ""}`;
    span.title = mark.messages.join("\n") + (stale ? "\n(from the last build; the code has changed since)" : "");
    span.textContent = String(line);
    fragment.append(span, separator);
  }
  elements.lineNumbers.replaceChildren(fragment);
}

/**
 * The coloured copy of the code drawn under the editor's transparent text
 * (c-highlight.js), kept at the same scroll position.
 */
function renderCodeColours() {
  elements.codeHighlight.innerHTML = highlightHtml(elements.editor.value, state.openFile);
  syncCodeColours();
}

function syncCodeColours() {
  elements.codeHighlight.scrollTop = elements.editor.scrollTop;
  elements.codeHighlight.scrollLeft = elements.editor.scrollLeft;
}

function updateCursorPosition() {
  const before = elements.editor.value.slice(0, elements.editor.selectionStart).split("\n");
  elements.cursorPosition.textContent = `Ln ${before.length}, Col ${before.at(-1).length + 1}`;
}

function buildIsCurrent() {
  return state.build !== null && state.build.source === projectKey(currentFiles());
}

/**
 * Whether the editor's code differs from the code the live run was started from. It is compared with the run's own
 * source, not with the last build: a Compile during a run, or a build that failed, does not change what runs.
 */
function runChanged() {
  return simulationLive() && state.session.source !== projectKey(currentFiles());
}

/**
 * Run (or Resume). While a program runs or is paused, Run takes the edited code: one click instead of Stop, then
 * Run. Its label and place stay the same; the editor's status shows that the code changed.
 */
function updateRunButton() {
  const sessionState = state.session.state;
  const changed = runChanged();
  const rerun = sessionState === "running" && changed;
  elements.runButton.disabled = state.busy !== null || (sessionState === "running" && !rerun) || sessionState === "starting" || state.session.reconnecting;
  elements.runButton.textContent = sessionState === "paused" && !changed ? "▶ Resume" : "▶ Run";
  elements.runButton.dataset.title ??= elements.runButton.title;
  elements.runButton.title = changed
    ? "Run the changed code: compiles it, then stops this run and starts the new one (Ctrl+Enter)"
    : elements.runButton.dataset.title;
}

function updateEditorStatus() {
  updateRunButton();
  const failed = state.problems.source === projectKey(currentFiles()) && state.problems.list.some((p) => p.severity === "error");
  let status = "pending";
  if (state.busy === "compiling") {
    elements.editorStatus.textContent = "Compiling…";
  } else if (buildIsCurrent()) {
    elements.editorStatus.textContent = "Built";
    status = "built";
  } else if (failed) {
    elements.editorStatus.textContent = `Build failed: ${summarize(state.problems.list)}`;
    status = "failed";
  } else if (state.build) {
    elements.editorStatus.textContent = "Changed since build";
  } else {
    elements.editorStatus.textContent = "Not built";
  }
  elements.editorStatus.dataset.state = status;
}

// ---------------------------------------------------------------------------
// Workspace integration
// ---------------------------------------------------------------------------

function simulationLive() {
  return state.session.state === "running" || state.session.state === "paused";
}

/** Pin states keyed by GPIO name, only while a simulation is live. */
function livePinStates() {
  return simulationLive() ? state.board.pins : {};
}

/** What the eye would see of the multiplexed displays (a four-digit display, an LED matrix), from every pin change (multiplex.js). */
const persistence = new Persistence();
/** Bumped on every change to the circuit, so that the multiplexed displays follow it. */
let circuitRevision = 0;
let followed = { diagram: null, revision: -1, pressed: "" };
/** How the DC motors turn, from every pin change (motor.js). */
const motion = new MotorMotion();
/** What the buzzers sound like, from every pin change (buzzer.js), and their sound on this computer. */
const tones = new BuzzerTones();
const AudioOutput = globalThis.AudioContext ?? globalThis.webkitAudioContext;
const sound = new BuzzerSound(AudioOutput ? () => new AudioOutput({ latencyHint: "interactive" }) : null, state.sound.muted ? 0 : state.sound.volume);

/** What is held and turned in the circuit now, as the netlist takes it. */
function circuitInputs() {
  return { pressed: state.pressed, turned: new Map([...state.encoders].map(([id, { quarter }]) => [id, quarter])) };
}
/** How the servos turn, from every pin change (servo.js). */
const servos = new ServoMotion();

/** Which pins a timer drives with PWM now, and how much of the time they are HIGH. */
const timerSignals = new TimerSignals();
/** The LEDs that look dimmer on a timer's PWM (decision D-055), as well as the board's own. A multiplexed display has its own rule. */
const DIMMED_KINDS = new Set(["led", "rgb-led"]);
let ledLights = { parts: [] };

/**
 * The pins on PWM (state.pwm), and the lights of state.circuit that hang on one: lit for a part of the time and as bright
 * as that looks, instead of on or off at the moment of this evaluation.
 */
function followPwm() {
  state.pwm = simulationLive() ? timerSignals.now() : {};
  for (const [id, lights] of Object.entries(litShares(ledLights, livePinStates(), state.pwm))) {
    for (const [name, { share, bare, pins }] of Object.entries(lights)) {
      const all = state.circuit.leds[id] ? state.circuit.leds : state.circuit.lights[id];
      const key = state.circuit.leds[id] ? id : name;
      if (share > 0) {
        const { periodNs } = state.pwm[pins[0]];
        all[key] = { on: true, share, glow: seenBrightness(share), reason: `lit ${shareText(share)} of the time (PWM at ${frequencyText(periodNs)})`, ...(bare && { warning: NO_RESISTOR }) };
      }
    }
  }
}

/** "18%", or "0.4%" of a small share. */
const shareText = (share) => `${share < 0.01 ? Number((share * 100).toPrecision(1)) : Math.round(share * 100)}%`;

/** What the logic analyzers record, from every pin change (logic-capture.js), and its picture in the Analyzer tab. */
const capture = new LogicCapture();
const logicView = new LogicView(elements.analyzerCanvas, capture, renderAnalyzer);

/** Points the multiplexed displays' lighting, the LEDs, the motors, the servos, the buzzers and the logic analyzers at the circuit as it is now (wires, held buttons). */
function followCircuit() {
  const inputs = circuitInputs();
  const pressed = [...state.pressed, ...[...inputs.turned].map(([id, quarter]) => `${id} ${quarter % ENCODER_QUARTERS}`)].sort().join(",");
  if (followed.diagram === history.diagram && followed.revision === circuitRevision && followed.pressed === pressed) {
    return;
  }
  followed = { diagram: history.diagram, revision: circuitRevision, pressed };
  persistence.follow(compileLights(history.diagram, CATALOG, inputs), Number(state.board.virtualTimeNs), livePinStates());
  ledLights = compileLights(history.diagram, CATALOG, inputs, (definition) => DIMMED_KINDS.has(definition.kind));
  motion.follow(compileDrives(history.diagram, CATALOG, inputs), Number(state.board.virtualTimeNs), livePinStates());
  const hadBuzzer = tones.any;
  tones.follow(compileBuzzers(history.diagram, CATALOG, inputs), Number(state.board.virtualTimeNs), livePinStates());
  if (tones.any && !hadBuzzer && simulationLive()) {
    sound.unlock(); // a buzzer added during a run: its sound is ready before its first note
  }
  servos.follow(compileServos(history.diagram, CATALOG, inputs), Number(state.board.virtualTimeNs), livePinStates());
  // After a run, the recording stays as it is.
  capture.follow(compileChannels(history.diagram, CATALOG, inputs), Number(state.board.virtualTimeNs), simulationLive() ? livePinStates() : null);
  renderAnalyzer();
}

/** The output tab that the student opened, "none" when they folded the output away: Run opens the signals only when neither speaks against it. */
let ownTab = null;

/** The Analyzer tab: there while the circuit has a logic analyzer; its tools, and what the pointer is on. */
function renderAnalyzer() {
  const present = history.diagram.parts.some((part) => CATALOG[part.type].kind === "logic-analyzer");
  if (present && elements.analyzerTab.hidden) {
    ownTab = null; // chosen before there was an Analyzer tab: no choice against it
  }
  elements.analyzerTab.hidden = !present;
  if (consoleTab !== "analyzer") {
    return;
  }
  if (!present) {
    selectConsoleTab("console");
    return;
  }
  const wired = capture.channels.length > 0;
  elements.analyzerHint.hidden = wired;
  elements.analyzerCanvas.hidden = !wired;
  elements.analyzerPause.textContent = logicView.paused ? "Resume" : "Pause";
  elements.analyzerPause.title = logicView.paused ? "Show the newest signals again" : "Hold the picture; the program runs on";
  elements.analyzerPause.setAttribute("aria-pressed", String(logicView.paused));
  elements.analyzerScale.textContent = `${formatSpan(logicView.division)}/div`;
  elements.analyzerZoomIn.disabled = !logicView.canZoomIn;
  elements.analyzerZoomOut.disabled = !logicView.canZoomOut;
  const text = logicView.readout ?? (logicView.paused ? "Paused. Drag to look back." : "");
  elements.analyzerStatus.textContent = text;
  elements.analyzerStatus.title = text;
}

/** When the last virtual time arrived, and the latest time motorTimeNs() gave: { ns, wallMs, shownNs }. */
let clock = { ns: 0, wallMs: 0, shownNs: 0 };
/** The simulator reports its time at least this often while it runs (engine.js STATUS_EVERY_MS), with some slack. */
const REPORT_GAP_MS = 400;

/** The virtual time to draw the motors at (and to end the buzzers' tones by): between two reports it runs on at the simulation's speed, so that a wheel turns evenly. */
function motorTimeNs() {
  const ns = Number(state.board.virtualTimeNs);
  if (ns !== clock.ns) {
    clock = { ns, wallMs: performance.now(), shownNs: ns < clock.ns ? ns : clock.shownNs };
  }
  if (state.session.state === "running") {
    const sinceMs = Math.min(REPORT_GAP_MS, performance.now() - clock.wallMs);
    clock.shownNs = Math.max(clock.shownNs, ns + sinceMs * 1e6 * (state.realTimeFactor ?? 1));
  }
  return Math.max(ns, clock.shownNs);
}

/** With less motion asked for, a motor's wheel stands still (the arrow and the percentage say how it turns) and a servo's arm goes to its angle at once. */
const lessMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
let motorFrame = 0;
/** Draws the motors and the servos each frame while one turns. Every change of the simulation starts it again (render()). */
function turnMotors() {
  if (motorFrame || state.session.state !== "running" || !(motion.turning || servos.turning)) {
    return;
  }
  motorFrame = requestAnimationFrame(() => {
    motorFrame = 0;
    workspace.refreshStates("dc-motor");
    workspace.refreshStates("servo");
    refreshPartLive?.();
    turnMotors();
  });
}

/** A tone's next cycle may arrive this much later than expected (ms) before the tone counts as ended: the page and the simulator pause now and then. */
const TONE_SLACK_MS = Object.freeze({ realTime: 50, slower: 600 });
let toneTimer = null;
/** Whether the buzzers are heard: not while the simulation is halted or the connection is lost. */
let playing = false;

/** Plays what the buzzers did since the last call. While one sounds it calls itself, since silence sends no event. */
function playBuzzers() {
  clearTimeout(toneTimer);
  toneTimer = null;
  if (state.session.state !== "running" || state.session.reconnecting) {
    playing = false;
    tones.take();
    sound.hush();
    return;
  }
  const rate = state.realTimeFactor ?? 1;
  tones.expire(motorTimeNs() - rate * 1e6 * (rate > 0.5 ? TONE_SLACK_MS.realTime : TONE_SLACK_MS.slower));
  const changes = tones.take();
  sound.play(playing ? changes : tones.current(), rate); // after a halt, a tone that went on is heard again
  playing = true;
  if (changes.length) {
    scheduleRefresh();
  }
  if (tones.sounding) {
    toneTimer = setTimeout(playBuzzers, 25);
  }
}

/** A rest shorter than this (ms) leaves the last note in view: the text would flicker between the notes. */
const NOTE_HOLD_MS = 200;
/** buzzer id -> { now (as below), seenMs }: the tone it had when it was last drawn. */
const lastTones = new Map();

/** What a buzzer does and why (describeBuzzer()), with its frequency, and `off` while this computer is muted. */
function buzzerNow(id) {
  const run = ["running", "paused"].includes(state.session.state) ? state.session.state : "stopped";
  const tone = tones.at(id);
  const { muted, volume } = state.sound;
  const reading = state.circuit.buzzers?.[id] ?? null;
  const now = { ...describeBuzzer({ run, reading, tone, sound: { available: sound.state !== "none", muted, volume } }), hz: tone.hz, off: muted || volume === 0 };
  if (now.mode === "tone") {
    lastTones.set(id, { now, seenMs: performance.now() });
  } else if (now.mode === "silent" && run === "running" && !reading?.fault) {
    const last = lastTones.get(id);
    if (last && performance.now() - last.seenMs < NOTE_HOLD_MS) {
      return { ...last.now, mode: "silent" };
    }
  }
  return now;
}

function frequencyText(periodNs) {
  const hz = 1e9 / periodNs;
  return hz >= 10_000 ? `${(hz / 1000).toFixed(1)} kHz` : `${Math.round(hz)} Hz`;
}

/** "PWM 60% at 200 Hz". */
function pwmText({ duty, periodNs }) {
  return `PWM ${Math.round(duty * 100)}% at ${frequencyText(periodNs)}`;
}

/** A GPIO pin as it is now, in words: its level and what gives it, or a timer's PWM signal as a whole. */
function pinText(gpio) {
  const pwm = state.pwm[gpio];
  return pwm
    ? { label: `PWM ${shareText(pwm.duty)}`, detail: `${timerName(pwm.source)}, HIGH ${shareText(pwm.duty)} of the time at ${frequencyText(pwm.periodNs)}`, pwm: true }
    : describePin(state.board, gpio);
}

/** What a DC motor does and why: ["Forward 60%.", "Driven with PWM 60% at 200 Hz."]. */
function motorLines(id) {
  if (!simulationLive()) {
    return ["Run the simulation to see how it turns."];
  }
  const { percent, drive, pwm } = motion.at(id, motorTimeNs());
  const now = state.circuit.motors?.[id];
  const speed = `${motorText({ percent })}.`;
  if (pwm) {
    return [speed, `Driven with ${pwmText(pwm)}: the speed follows the average voltage.`];
  }
  if (drive === null) {
    return [speed, `${percent === 0 ? "Not driven" : "Running out, not driven"}: ${now?.reason ?? "not connected"}.`];
  }
  if (drive === 0) {
    return [speed, `Fast stop: ${now?.reason ?? ""}, no voltage across the motor.`];
  }
  return [speed, `Driven steadily: ${now?.reason ?? ""}.`];
}

/** What a servo does now: servos.at(), or null while no simulation runs. */
const servoNow = (id) => (simulationLive() ? servos.at(id, motorTimeNs()) : null);

/** An H-bridge pin as it is now: "HIGH", "LOW", "PWM 60% at 200 Hz", an output's voltage, or "off". */
function bridgePinText(id, pin) {
  const { levels, volts } = state.circuit.bridges[id];
  const pwm = motion.pwmOn(`${id}:${pin}`);
  if (pwm) {
    return pwmText(pwm);
  }
  const half = CATALOG.l293d.halves.find(({ output }) => output === pin);
  // While its enable carries PWM, an output at 0 V is off for a part of each cycle: say what it switches to.
  const level = levels[half && motion.pwmOn(`${id}:${half.enable}`) ? half.input : pin];
  if (half) {
    return level === null ? "off" : level ? `${volts} V` : "0 V";
  }
  return level === null ? "not driven" : level ? "HIGH" : "LOW";
}

/** An H-bridge chip's power, and each bridge's control pins and outputs: one line each. */
function bridgeLines(part) {
  const bridge = simulationLive() ? state.circuit.bridges?.[part.id] : null;
  if (!bridge) {
    return ["Run the simulation to see its inputs and outputs."];
  }
  const { halves } = CATALOG[part.type];
  const lines = [bridge.problem ? `No power: ${bridge.problem}.` : `Powered: the outputs switch ${bridge.volts} V.`];
  for (const enable of new Set(halves.map((half) => half.enable))) {
    const own = halves.filter((half) => half.enable === enable);
    const show = (pin) => `${pin} ${bridgePinText(part.id, pin)}`;
    if (own.some(({ input, output }) => bridge.levels[input] !== null || bridge.levels[output] !== null) || bridge.levels[enable] !== null) {
      lines.push(`${show(enable)} · ${own.map((half) => show(half.input)).join(" · ")} → ${own.map((half) => show(half.output)).join(" · ")}`);
    }
  }
  return lines;
}

/**
 * A part's lights as shown, { name: { on, reason } }, or null while no simulation is live: a multiplexed
 * display's as the eye would see them over the last 20 ms of virtual time, the others' as they are now.
 */
function shownLights(part) {
  if (!simulationLive()) {
    return null;
  }
  if (!CATALOG[part.type].multiplexed) {
    return state.circuit.lights?.[part.id] ?? {};
  }
  const shares = persistence.shares()[part.id] ?? {};
  return Object.fromEntries(Object.entries(shares).map(([name, share]) => [name, share >= SEEN_SHARE
    ? { on: true, reason: `lit ${Math.round(share * 100)}% of the time: seen` }
    : { on: false, reason: share > 0 ? `lit only ${(share * 100).toFixed(1)}% of the time: too briefly to be seen` : "not lit" }]));
}

/** "Lit: A B DP", 'Shows "12.34"' or "12 of 64 LEDs lit" (a part's own readout), or `nothing`; on PWM "Lit: R 100% G 5%". */
function litText(definition, lights, nothing = "Nothing lit") {
  const on = Object.entries(lights).filter(([, light]) => light.on);
  if (definition.readout) {
    return definition.readout(on.map(([name]) => name));
  }
  const dimmed = on.some(([, light]) => light.share !== undefined);
  return on.length ? `Lit: ${on.map(([name, { share }]) => (dimmed ? `${name} ${shareText(share ?? 1)}` : name)).join(" ")}` : nothing;
}

const workspace = new Workspace(elements.canvas, elements.tooltip, {
  catalog: CATALOG,
  history,
  getPartState(part) {
    const definition = CATALOG[part.type];
    if (definition.kind === "board") {
      return {
        live: simulationLive(),
        pins: livePinStates(),
        glow: Object.fromEntries(Object.values(BOARD_LEDS).filter((gpio) => state.pwm[gpio]).map((gpio) => {
          const { duty, high } = state.pwm[gpio];
          return [gpio, high.level === 1 && high.drive === "output" ? seenBrightness(duty) : 0];
        })),
        pressed: state.pressed,
        fault: simulationLive() ? state.board.fault : null,
      };
    }
    if (definition.kind === "led") {
      const led = simulationLive() ? state.circuit.leds[part.id] : null;
      return { on: led?.on === true, ...(led?.glow !== undefined && { glow: led.glow }) };
    }
    if (definition.lights) {
      const lights = Object.entries(shownLights(part) ?? {});
      const dimmed = lights.filter(([, light]) => light.glow !== undefined);
      return {
        lights: Object.fromEntries(lights.map(([name, light]) => [name, light.on])),
        ...(dimmed.length && { glow: Object.fromEntries(dimmed.map(([name, light]) => [name, light.glow])) }),
      };
    }
    if (definition.kind === "dc-motor") {
      const now = simulationLive() ? motion.at(part.id, motorTimeNs()) : null;
      return { motion: now && lessMotion.matches ? { ...now, angle: 0 } : now };
    }
    if (definition.kind === "buzzer") {
      return { sound: buzzerNow(part.id) };
    }
    if (definition.kind === "servo") {
      const now = servoNow(part.id);
      return { servo: now && { ...describeServo(now), angle: lessMotion.matches ? now.target ?? now.angle : now.angle } };
    }
    if (definition.kind === "distance-sensor") {
      return { sonar: distanceNowInWords(part) };
    }
    if (definition.kind === "pushbutton") {
      return { pressed: state.pressed.has(part.id) };
    }
    if (definition.kind === "keypad") {
      return { keys: heldKeys(part.id) };
    }
    if (definition.kind === "joystick") {
      const { x, y } = stickNow(part);
      return { x, y, pressed: state.pressed.has(part.id) };
    }
    if (definition.kind === "encoder") {
      return { steps: stepsTurned(part.id), pressed: state.pressed.has(part.id) };
    }
    if ((definition.kind === "ldr" || definition.kind === "tmp36") && state.turningSensor?.id === part.id) {
      return { value: state.turningSensor.value };
    }
    if (definition.kind === "lcd1602") {
      const lcd = state.lcds.get(part.id);
      return {
        lcd: simulationLive() && lcd ? lcd.snapshot() : null,
        // From the voltage on V0: the characters fade as a knob there turns (state.analog follows it while it is dragged).
        contrast: contrastOf(lcd?.binding, state.analog)?.level,
      };
    }
    if (definition.kind === "lcd1602-i2c") {
      return { lcd: simulationLive() ? state.lcds.get(part.id)?.snapshot() ?? null : null };
    }
    if (definition.kind === "potentiometer" && state.turningPot?.id === part.id) {
      return { position: state.turningPot.position };
    }
    return {};
  },
  getPinInfo(part, pinName) {
    if (!part) {
      return null;
    }
    const definition = CATALOG[part.type];
    if (definition.kind === "board") {
      const info = BOARD_PART.pinInfo(pinName);
      if (info.gpio) {
        const live = simulationLive() ? pinText(info.gpio) : null;
        const analog = analogInputOf(info.gpio);
        if (analog) {
          info.lines.push(analog.tooltip);
        }
        const digital = analog ? "Digital (GPIO model)" : "Simulation";
        info.lines.push(live ? `${digital}: ${live.label} (${live.detail})` : "Simulation: not running");
      }
      return info;
    }
    const pin = definition.pins.find((p) => p.name === pinName);
    const lines = [definition.status === "simulated" ? "Logic-level model" : "Editor only — no electrical model yet"];
    if (definition.kind === "potentiometer") {
      const pot = state.analog.pots[part.id];
      lines[0] = "Ideal voltage divider (analog)";
      lines.push(pot ? `Wiper: ${pot.reason}` : "Wiper: not evaluated");
      const drives = [
        ...(pot?.pins.length ? [`Drives ADC input ${pot.pins.join(", ")}`] : []),
        ...(pot?.lcds ?? []).map((id) => `Sets the contrast of ${id} (V0)${lcdContrastPercent(id) === null ? "" : `, now ${lcdContrastPercent(id)}%`}`),
      ];
      lines.push(...(drives.length ? drives : ["SIG is not wired to an ADC pin"]));
    }
    if (definition.kind === "ldr" || definition.kind === "tmp36") {
      const sensor = state.analog.sensors?.[part.id];
      lines[0] = definition.kind === "ldr" ? "Light-dependent resistor in a divider (analog)" : "Analog temperature sensor";
      lines.push(sensor ? sensor.reason : "Not evaluated");
      lines.push(sensor?.pins.length ? `Drives ADC input ${sensor.pins.join(", ")}` : "Not on an ADC pin");
    }
    if (definition.kind === "joystick") {
      lines[0] = pinName === "SW" ? "Push button to GND (logic-level model)" : "Two potentiometers (analog) and a push button";
      if (JOYSTICK_AXES[pinName]) {
        lines.push(axisText(part.id, pinName));
      } else if (pinName === "SW") {
        lines.push(switchText(part.id));
      }
      lines.push(...stickWarnings(part.id));
    }
    if (definition.kind === "encoder") {
      lines[0] = pinName === "SW" ? "Push button to GND (logic-level model)" : "Two contacts to GND, each with a pull-up to + (logic-level model)";
      if (pinName === "CLK" || pinName === "DT") {
        lines.push(contactText(part, pinName));
      } else if (pinName === "SW") {
        lines.push(switchText(part.id));
      }
      lines.push(...encoderWarnings(part.id));
    }
    if (definition.kind === "keypad") {
      lines[0] = "Key matrix: a held key joins its row and column (GPIO model)";
      const held = [...heldKeys(part.id)];
      lines.push(held.length ? `Held: ${held.join(" ")}` : "No key held");
    }
    if (definition.kind === "led" && simulationLive()) {
      const led = state.circuit.leds[part.id];
      lines.push(led ? `LED ${led.on ? "ON" : "off"}: ${led.reason}` : "LED off");
    }
    if (definition.lights) {
      const common = part.attrs?.common === "anode" ? "anode" : "cathode";
      lines[0] = definition.sharing?.(common) ?? `LEDs with a common ${common} (logic-level model)`;
      const lights = shownLights(part);
      const light = lights?.[pinName];
      if (!lights) {
        lines.push("Simulation: not running");
      } else if (light) {
        lines.push(`${pinName} ${light.on ? "ON" : "off"}: ${light.reason}`);
      } else {
        lines.push(litText(definition, lights));
      }
    }
    if (definition.kind === "dc-motor") {
      lines[0] = "Speed from the average voltage between + and − (no load)";
      lines.push(...motorLines(part.id));
    }
    if (definition.kind === "buzzer") {
      lines[0] = "It plays the frequency of its signal";
      lines.push(...buzzerNow(part.id).lines);
    }
    if (definition.kind === "servo") {
      lines[0] = "Turns to the angle that the pulse on PWM sets (no load)";
      lines.push(...describeServo(servoNow(part.id)).lines);
    }
    if (definition.kind === "distance-sensor") {
      lines[0] = "It times an echo: 58 µs for each cm";
      lines.push(...distanceNowInWords(part).lines);
    }
    if (definition.kind === "h-bridge") {
      lines[0] = "Half-H driver outputs by the data sheet's truth table";
      if (!simulationLive()) {
        lines.push("Simulation: not running");
      } else {
        const problem = state.circuit.bridges[part.id]?.problem;
        if (["enable", "input", "output"].includes(pin?.use)) {
          lines.push(`${pinName}: ${bridgePinText(part.id, pinName)}`);
        }
        lines.push(problem ? `No power: ${problem}` : "Powered");
      }
    }
    if (definition.kind === "dip-switch") {
      const n = Number.parseInt(pinName, 10);
      lines[0] = "Switch contacts (GPIO model)";
      lines.push(dipStates(part)[n - 1] ? `Switch ${n} is ON: ${n}a and ${n}b are joined` : `Switch ${n} is OFF: ${n}a and ${n}b are apart`);
    }
    if (definition.kind === "lcd1602") {
      lines[0] = "HD44780 model driven by firmware GPIO writes";
      const binding = bindLcd(history.diagram, CATALOG, part.id);
      lines.push(`Interface: ${binding.interface}${binding.powered ? "" : " (not powered)"}`);
      const contrast = contrastOf(binding, state.analog);
      if (contrast) {
        const from = contrast.open ? "open, pulled up to" : `${contrast.volts.toFixed(2)} V${contrast.pot ? ` from ${contrast.pot}` : ""}, of`;
        lines.push(`Contrast: ${Math.round(contrast.level * 100)}% (V0 ${from} ${contrast.supplyVolts} V on VDD)`);
      } else if (pinName === "V0") {
        lines.push("Contrast: full (the voltage on V0 is not modeled here)");
      }
      const lcd = simulationLive() ? state.lcds.get(part.id)?.snapshot() : null;
      if (lcd) {
        lines.push(`${lcd.mode.bits}-bit, ${lcd.mode.lines}-line, display ${lcd.displayOn ? "on" : "off"}, ${lcd.instructions} transfers`);
      }
      lines.push(...binding.errors, ...binding.notes);
    }
    if (definition.kind === "lcd1602-i2c") {
      lines[0] = "PCF8574 and HD44780 model, driven by the bytes I2C0 sends";
      lines.push(...i2cLcdLines(part));
    }
    return { kind: "part", title: `${part.id} · ${pin?.label ?? pinName}`, lines };
  },
  /** What a knob turned (or a joystick tilted) on the drawing sets now: its percentage, the wiper voltage, and an LCD's contrast. */
  getKnobInfo(part) {
    if (CATALOG[part.type].kind === "joystick") {
      const { x, y } = stickNow(part);
      return { title: `${part.id} X ${x}%, Y ${y}%`, lines: [axisText(part.id, "VRx"), axisText(part.id, "VRy"), switchText(part.id)] };
    }
    if (CATALOG[part.type].kind === "encoder") {
      return { title: `${part.id} ${turnedText(part.id)}`, lines: [contactText(part, "CLK"), contactText(part, "DT"), switchText(part.id)] };
    }
    const pot = state.analog.pots[part.id];
    const position = pot?.position ?? sliderPosition(part);
    const lines = [pot?.volts == null ? "Wiper: wire VCC and GND to the board's supply" : `Wiper ${pot.volts.toFixed(2)} V`];
    for (const id of pot?.lcds ?? []) {
      const contrast = lcdContrastPercent(id);
      lines.push(`${id} contrast ${contrast === null ? "full" : `${contrast}%`} (V0)`);
    }
    if (pot?.pins?.length) {
      lines.push(`To ${pot.pins.join(", ")}`);
    }
    return { title: `${part.id} knob ${position}%`, lines };
  },
  /** A knob turned on the drawing: the same as its slider in the inspector (live while held, stored on release). */
  onKnob(part, position, released) {
    if (released) {
      releasePotentiometer(part.id, position);
    } else {
      turnPotentiometer(part.id, position);
    }
  },
  /** A joystick's stick dragged on the drawing: it tilts while it is held and springs back (null) when it is let go. */
  onStick: (part, tilt) => tiltStick(part.id, tilt),
  /** A rotary encoder's knob dragged around on the drawing: so many steps on, clockwise positive. */
  onTurn: (part, steps) => turnEncoder(part.id, steps),
  isLive: () => simulationLive(),
  isInteractive(part, node) {
    const kind = CATALOG[part.type].kind;
    if (kind === "buzzer") {
      return node?.dataset.input === "MUTE"; // its speaker button is this computer's, not the circuit's: at any time
    }
    if (!simulationLive()) {
      return false;
    }
    return kind === "pushbutton" || ((kind === "board" || kind === "keypad" || kind === "dip-switch" || kind === "joystick" || kind === "encoder") && Boolean(node?.dataset.input));
  },
  onPress(part, pressed, target) {
    const kind = CATALOG[part.type].kind;
    if (kind === "buzzer") {
      if (pressed) {
        toggleMute();
      }
      return;
    }
    if (kind === "dip-switch") {
      if (pressed) {
        flipDipSwitch(part.id, Number(target)); // a DIP switch stays where it is flipped
      }
      return;
    }
    if (kind === "joystick" && target) {
      leanStick(part, target, pressed);
      return;
    }
    if (kind === "encoder" && target) {
      if (pressed) {
        turnEncoder(part.id, target === "cw" ? 1 : -1); // a button beside the knob: one step
      }
      return;
    }
    if (kind === "joystick" || kind === "encoder") {
      pressSwitch(part.id, pressed);
      return;
    }
    const key = kind === "board" ? target : kind === "keypad" ? `${part.id}:${target}` : part.id;
    if (pressed) {
      state.pressed.add(key);
    } else {
      state.pressed.delete(key);
    }
    if (kind === "board" && target === "RESET") {
      // Releasing the board's RESET switch resets the MCU.
      if (!pressed) {
        control("reset");
      }
    } else if (kind === "board") {
      sendInput(target, pressed);
    } else {
      const what = kind === "keypad" ? `${part.id} key ${target}` : part.id;
      log(`${what} ${pressed ? "pressed" : "released"}`, "info", state.board.virtualTimeNs, { category: "input" });
      reevaluateCircuit();
    }
    workspace.refreshStates();
    if (kind === "keypad") {
      refreshPartControls?.();
    }
  },
});

workspace.addEventListener("change", (event) => {
  circuitRevision += 1;
  saveCircuitDraft();
  syncLcds();
  reevaluateCircuit();
  updateWiringCheck();
  renderToolbar();
  renderPinTable();
  refreshPartControls?.();
  updateCanvasHint();
  suggestFit();
  workspaceMessage(event.detail.label);
});

/** First steps over the canvas while the circuit is the bare board. */
function updateCanvasHint() {
  elements.canvasHint.hidden = history.diagram.parts.some((part) => CATALOG[part.type]?.kind !== "board");
}
workspace.addEventListener("clipboard", (event) => {
  const { action, parts, wires, relocated, crowded, panned } = event.detail;
  const what = `${parts} part${parts === 1 ? "" : "s"}${wires ? ` and ${wires} wire${wires === 1 ? "" : "s"} between them` : ""}`;
  if (relocated) {
    // Short enough for one line at 1024 px.
    const verb = { add: "Added", duplicate: "Duplicated" }[action] ?? "Pasted";
    if (panned) {
      workspaceMessage(`${verb} beside the circuit; the view moved to show it.`);
      return;
    }
    workspaceMessage(crowded ? `${verb} into view; no free space, so it overlaps.` : `${verb} into free space in view.`);
    return;
  }
  workspaceMessage(`${action === "cut" ? "Cut" : "Copied"} ${what}. Ctrl+V pastes.`);
});
workspace.addEventListener("select", () => {
  renderToolbar();
  renderSelectionPanel();
  // A selected part or wire has properties to show; the board alone does not.
  const selection = workspace.selection;
  const part = selection?.kind === "part" ? findPart(history.diagram, selection.id) : null;
  if (selection && !(part && CATALOG[part.type].kind === "board")) {
    shell.revealInspector();
  }
});
workspace.addEventListener("view", () => {
  elements.zoomValue.textContent = `${Math.round(workspace.zoomLevel * 100)}%`;
  elements.gridToggle.setAttribute("aria-pressed", String(workspace.showGrid));
  elements.snapToggle.setAttribute("aria-pressed", String(workspace.snapToGrid));
  suggestFit();
});

/** Fit stands out while part of the circuit is out of view (the student's zoom stays theirs until they use it). */
function suggestFit() {
  const out = !workspace.circuitInView;
  elements.fitButton.classList.toggle("is-suggested", out);
  elements.fitButton.title = out ? "Part of the circuit is out of view: fit the circuit to the view (F)" : "Fit the circuit to the view (F)";
}
workspace.addEventListener("wire", (event) => {
  const { detail } = event;
  if (detail.state === "started" || detail.state === "waiting") {
    workspaceMessage(`Wiring from ${detail.from} — click a target pin, or empty canvas for a bend (Esc cancels).`);
  } else if (detail.state === "bend") {
    workspaceMessage(`Bend ${detail.bends} added — click a target pin, or add another bend (Esc cancels).`);
  } else if (detail.state === "dragging") {
    workspaceMessage(`Wiring from ${detail.from} — release on a target pin (Esc cancels).`);
  } else if (detail.state === "invalid") {
    workspaceMessage(detail.error, "error");
  } else if (detail.state === "created") {
    workspaceMessage(`Connected ${detail.connection[0]} → ${detail.connection[1]}.`);
  } else if (detail.state === "cancelled") {
    workspaceMessage(detail.message);
  }
});

/**
 * Re-evaluates the wired circuit with the latest simulator pin states and
 * pushes any changed external drives to the GPIO model; resolves once those are applied.
 */
function reevaluateCircuit() {
  followCircuit();
  state.circuit = evaluateCircuit(history.diagram, CATALOG, livePinStates(), circuitInputs());
  followPwm();
  const { turningPot, turningSensor, tiltedStick } = state;
  state.analog = evaluateAnalog(history.diagram, CATALOG, {
    positions: {
      ...(turningPot ? { [turningPot.id]: turningPot.position } : {}),
      ...(tiltedStick ? Object.fromEntries(Object.entries(JOYSTICK_AXES).map(([pin, axis]) => [`${tiltedStick.id} ${pin}`, tiltedStick[axis]])) : {}),
    },
    values: turningSensor ? { [turningSensor.id]: turningSensor.value } : {},
  });
  const errors = [...state.circuit.errors, ...state.analog.errors];
  if (errors.length) {
    workspaceMessage(errors[0], "error");
  }
  const driven = syncExternalDrives();
  syncAnalogInputs();
  syncPinLinks();
  syncI2cDevices();
  syncDistanceSensors();
  return driven;
}

/** The keys of a keypad held now. */
function heldKeys(id) {
  return new Set(KEYPAD_KEYS.filter((key) => state.pressed.has(`${id}:${key}`)));
}

/**
 * Sends the pin groups joined through held keypad keys when they change. They go
 * in order with the board switches, so a quick tap is never left held; each
 * request has all the groups, and the last one sent is the one that stays.
 */
function syncPinLinks() {
  if (!simulationLive() || !state.session.id || waitsForContacts()) {
    return;
  }
  const links = state.circuit.links ?? [];
  const wanted = JSON.stringify(links);
  if (wanted === state.appliedLinks) {
    return;
  }
  state.appliedLinks = wanted;
  const sessionId = state.session.id;
  switchesSent = switchesSent.then(async () => {
    if (state.session.id !== sessionId || !simulationLive()) {
      return; // that run ended while this change waited
    }
    await sendChange({ links }, "Keypad keys");
  });
}

/** Pushes potentiometer wiper voltages to the ADC model (only changes). */
function syncAnalogInputs() {
  if (!simulationLive() || !state.session.id) {
    return;
  }
  for (const [gpio, volts] of Object.entries(state.analog.inputs)) {
    if (state.appliedAnalog.get(gpio) !== volts) {
      state.appliedAnalog.set(gpio, volts);
      sendAnalog({ analog: gpio, volts });
    }
  }
  for (const gpio of [...state.appliedAnalog.keys()]) {
    if (state.analog.inputs[gpio] === undefined) {
      state.appliedAnalog.delete(gpio);
      sendAnalog({ analog: gpio, volts: null });
    }
  }
}

/**
 * Voltages on their way to the simulator. A knob being turned changes its
 * voltage with every pointer move: each pin has one request at a time, at most
 * 20 a second, and the voltage the knob stops at is always the last one sent.
 */
const analogSender = new LatestSender(async ([body, what]) => {
  if (simulationLive()) {
    await sendChange(body, what);
  }
});

const sendAnalog = (body) => sendPaced(body, `Analog input ${JSON.stringify(body)}`);

function sendPaced(body, what) {
  const change = [body, what];
  state.session.inputs.set(inputKey(body), change); // the newest, also for a reconnect while it waits
  analogSender.push(inputKey(body), change);
}

/**
 * Keeps one HD44780 simulation per LCD1602 part. Rewiring during a run
 * re-binds the pins but keeps the controller state; a newly added LCD powers
 * up at the current virtual time.
 */
function syncLcds({ restart = false } = {}) {
  if (restart) {
    state.lcds.clear();
  }
  const ids = new Set();
  for (const part of history.diagram.parts) {
    if (CATALOG[part.type]?.kind === "lcd1602-i2c") {
      ids.add(part.id);
      const binding = bindI2cLcd(history.diagram, CATALOG, part.id);
      const existing = state.lcds.get(part.id);
      if (existing && !(binding.powered && !existing.binding.powered)) {
        existing.binding = binding;
      } else { // new, or its power came back: it starts from power-on
        const powerOnNs = restart ? 0n : BigInt(state.board.virtualTimeNs ?? 0);
        state.lcds.set(part.id, Object.assign(new I2cLcdSimulation(binding, { powerOnNs }), { reportedWarnings: 0 }));
      }
      continue;
    }
    if (CATALOG[part.type]?.kind !== "lcd1602") {
      continue;
    }
    ids.add(part.id);
    const binding = bindLcd(history.diagram, CATALOG, part.id);
    if (restart && binding.powered && !binding.contrastConnected) {
      log(`${part.id}: ${binding.notes[0]}`, "warning", undefined, { category: "peripheral" }); // blank: say why
    }
    const existing = state.lcds.get(part.id);
    if (existing) {
      const pins = ({ signals, powered }) => JSON.stringify([signals, powered]);
      existing.rewired ||= simulationLive() && pins(existing.binding) !== pins(binding);
      existing.binding = binding;
    } else {
      const powerOnNs = restart ? 0n : BigInt(state.board.virtualTimeNs ?? 0);
      state.lcds.set(part.id, Object.assign(new LcdSimulation(binding, { powerOnNs }), { reportedWarnings: 0, rewired: !restart && simulationLive() }));
    }
  }
  for (const id of [...state.lcds.keys()]) {
    if (!ids.has(id)) {
      state.lcds.delete(id);
    }
  }
}

/** What the circuit has on the I2C bus, for the engine's I2C0 (Machine.setI2cDevices). */
function i2cDevices() {
  return [...state.lcds.values()].map((lcd) => lcd.binding.device).filter(Boolean);
}

/** Sends the devices on the I2C bus when their wiring, power or address changes; in order, the last one stays. */
function syncI2cDevices() {
  if (!simulationLive() || !state.session.id || !state.i2c.supported) {
    return;
  }
  const devices = i2cDevices();
  const wanted = JSON.stringify(devices);
  if (wanted === state.i2c.applied) {
    return;
  }
  state.i2c.applied = wanted;
  const sessionId = state.session.id;
  switchesSent = switchesSent.then(async () => {
    if (state.session.id !== sessionId || !simulationLive()) {
      return; // that run ended while this change waited
    }
    await sendChange({ i2c: devices }, "I2C devices");
  });
}

/** The circuit's distance sensors, for the engine (Machine.setDistanceSensors), each at the distance where its slider is now. */
function distanceSensors() {
  const sensors = compileDistanceSensors(history.diagram, CATALOG, circuitInputs());
  state.distance.problems = Object.fromEntries(sensors.map(({ id, problem }) => [id, problem]));
  return sensors.map(({ id, trig, echo, powered }) => ({ id, trig, echo, powered, cm: distanceNow(findPart(history.diagram, id)) }));
}

/** A sensor's distance in cm, also while its slider is dragged; null with nothing in range. */
function distanceNow(part) {
  const cm = distanceOf(part);
  return cm !== null && state.turningSensor?.id === part.id ? state.turningSensor.value : cm;
}

/** Sends the distance sensors when their wiring, power or distance changes: at most 20 times a second, the last one stays. */
function syncDistanceSensors() {
  if (!state.distance.supported) {
    return;
  }
  const sensors = distanceSensors();
  const wanted = JSON.stringify(sensors);
  if (!simulationLive() || !state.session.id || wanted === state.distance.applied) {
    return;
  }
  state.distance.applied = wanted;
  sendPaced({ distance: sensors }, "Distance sensors");
}

/** What a distance sensor does now, in words (describeDistanceSensor()). */
function distanceNowInWords(part) {
  if (!state.distance.supported) {
    return { mode: "idle", text: formatDistance(distanceNow(part)), lines: ["This edition has no distance sensor: nothing is measured. Use the browser edition for this part."] };
  }
  return describeDistanceSensor(distanceNow(part), simulationLive() ? {
    problem: state.distance.problems[part.id] ?? null,
    reports: state.distance.reports.get(part.id) ?? {},
    atNs: Number(state.board.virtualTimeNs),
  } : null);
}

/** What to know about an I2C LCD: where it answers and what it received, or what is wrong with its wiring. */
function i2cLcdLines(part) {
  const { errors, notes, address, ready } = state.lcds.get(part.id)?.binding ?? bindI2cLcd(history.diagram, CATALOG, part.id);
  const lines = state.i2c.supported ? [] : ["I2C0 is not modeled in this edition: the display cannot be written"];
  if (ready) {
    lines.push(`Answers at address ${formatI2cAddress(address)} on PB2 (SCL) and PB3 (SDA)`);
    const lcd = simulationLive() ? state.lcds.get(part.id)?.snapshot() : null;
    if (lcd) {
      lines.push(lcd.bytes ? `${lcd.bytes} bytes received; display ${lcd.displayOn ? "on" : "off"}, backlight ${lcd.backlight ? "on" : "off"}` : "No byte received yet");
    }
  }
  return [...lines, ...errors, ...notes];
}

function feedLcds(event) {
  for (const [id, lcd] of state.lcds) {
    lcd.handleEvent(event);
    const { warnings } = lcd.controller;
    while (lcd.reportedWarnings < warnings.length) {
      const warning = warnings[lcd.reportedWarnings++];
      log(`${id}: ${warning.detail}`, "warning", warning.virtualTimeNs, { category: "peripheral" });
    }
  }
}

/** What a circuit puts on the board's GPIO pins: gpio → "high" or "low". */
function drivesOf(circuit) {
  return new Map(Object.entries(circuit.boardInputs).filter(([, { level }]) => level !== null).map(([gpio, { level }]) => [gpio, level ? "high" : "low"]));
}

function syncExternalDrives() {
  if (!simulationLive() || !state.session.id || waitsForContacts()) {
    return Promise.resolve();
  }
  const sent = [];
  const wanted = drivesOf(state.circuit);
  for (const [gpio, level] of wanted) {
    if (state.appliedDrives.get(gpio) !== level) {
      state.appliedDrives.set(gpio, level);
      sent.push(drivePin(gpio, level));
    }
  }
  for (const gpio of [...state.appliedDrives.keys()]) {
    if (!wanted.has(gpio)) {
      state.appliedDrives.delete(gpio);
      sent.push(drivePin(gpio, "release"));
    }
  }
  return Promise.all(sent);
}

// ---------------------------------------------------------------------------
// Drafts of the student's work
// ---------------------------------------------------------------------------

const DRAFT_STATUS = {
  saved: {
    text: "Saved in this browser",
    title: "Your code and circuit are kept in this browser's local storage and restored when the page reloads. " +
      "This is not a backup: clearing site data or using another browser loses them. Save downloads the circuit as diagram.json.",
  },
  failed: {
    text: "Not saved: browser storage full or blocked",
    title: "Your latest changes are not stored and will be lost on reload. Keep a copy: Save downloads the circuit " +
      "(diagram.json); copy your code into a file.",
  },
  unavailable: {
    text: "Not saved: browser storage unavailable",
    title: "This browser does not allow local storage here, so your work will be lost on reload. Keep a copy: Save " +
      "downloads the circuit (diagram.json); copy your code into a file.",
  },
  idle: { text: "", title: "" },
};

function currentWork() {
  return { source: projectKey(currentFiles()), diagramText: serializeDiagram(history.diagram) };
}

function saveCircuitDraft() {
  drafts.saveDiagram(serializeDiagram(history.diagram));
  renderDraftStatus();
}

function saveSourceDraft() {
  const files = currentFiles();
  const edited = projectKey(files) !== state.baseline.source;
  // Before the examples arrive, keep the restored draft's example.
  const exampleId = state.baseline.exampleId ?? restored.source?.exampleId ?? null;
  drafts.saveFiles({ exampleId, files: edited ? files : null });
  renderDraftStatus();
}

let draftWarningShown = false;
function renderDraftStatus() {
  const status = drafts.status;
  const { text, title } = DRAFT_STATUS[status];
  elements.draftStatus.textContent = text;
  elements.draftStatus.title = title;
  elements.draftStatus.dataset.status = status;
  if ((status === "failed" || status === "unavailable") && !draftWarningShown) {
    draftWarningShown = true;
    const reason = status === "failed" ? `Browser storage refused the draft (${drafts.lastError?.name ?? "error"})` : "Browser storage is unavailable";
    log(`${reason}: your code and circuit are not saved and will be lost on reload. Save downloads the circuit; copy your code into a file.`, "warning", undefined, { category: "workspace" });
  } else if (status === "saved") {
    draftWarningShown = false;
  }
}

function loadDiagramText(text, origin) {
  const { diagram, errors } = parseDiagram(text, CATALOG);
  if (!diagram) {
    workspaceMessage(`Could not load ${origin}: ${errors[0]}`, "error");
    log(`Diagram ${origin} rejected: ${errors.join(" ")}`, "error", undefined, { category: "workspace" });
    return false;
  }
  history.reset(diagram);
  stopWiringCheck();
  // A replaced circuit starts a new context: only importDiagramFile marks it as a loaded file again.
  state.importedCircuit = null;
  workspace.select(null);
  workspace.render();
  workspace.fit();
  saveCircuitDraft();
  reevaluateCircuit();
  renderToolbar();
  renderPinTable();
  updateCanvasHint();
  workspaceMessage(`Loaded ${origin}.`);
  return true;
}

/**
 * Whether replacing the circuit would lose the student's work: it differs
 * from the example it started from and from the last diagram file loaded.
 * A bare LaunchPad with nothing to undo has nothing to lose.
 */
function circuitAtRisk() {
  const current = serializeDiagram(history.diagram);
  if (current === state.baseline.diagramText || current === state.importedCircuit) {
    return false;
  }
  const bare = history.diagram.connections.length === 0
    && history.diagram.parts.every((part) => CATALOG[part.type].kind === "board");
  return !bare || history.canUndo;
}

/**
 * A diagram file chosen with Load. Invalid files are rejected without
 * touching anything; a valid file that would replace circuit work is
 * confirmed first, before the circuit, its undo history, or its draft
 * change. The firmware source is never affected.
 */
function importDiagramFile(text, name) {
  const { diagram } = parseDiagram(text, CATALOG);
  if (!diagram) {
    loadDiagramText(text, name); // reports the error; the circuit stays
    return;
  }
  if (serializeDiagram(diagram) === serializeDiagram(history.diagram)) {
    workspaceMessage(`${name} matches the current circuit; nothing changed.`);
    return;
  }
  if (circuitAtRisk() && !window.confirm(
    `Load "${name}"?\n\nThis replaces your current circuit and clears its undo history. Your ${fileNames(state.files)} ${state.files.length > 1 ? "are" : "is"} not changed.` +
      "\n\nChoose Cancel to keep your circuit (Save downloads it as diagram.json first).",
  )) {
    workspaceMessage(`Kept your circuit; ${name} was not loaded.`);
    return;
  }
  if (loadDiagramText(text, name)) {
    state.importedCircuit = serializeDiagram(history.diagram);
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const SESSION_LABELS = {
  none: "No firmware running",
  starting: "Starting the browser engine…",
  paused: "Halted",
  running: "Running",
  stopped: "Stopped",
  error: "Error",
};

function render() {
  const sessionState = state.session.state;
  const busy = state.busy !== null;
  const live = simulationLive();

  elements.compileButton.disabled = busy;
  updateRunButton();
  elements.pauseButton.disabled = sessionState !== "running" || state.session.reconnecting;
  elements.resetButton.disabled = !live || state.session.reconnecting;
  elements.stopButton.disabled = !(live || sessionState === "starting");
  elements.exampleSelect.disabled = busy;
  elements.canvas.classList.toggle("is-live", live);

  const label = state.busy === "compiling" ? "Compiling…" : state.session.reconnecting ? "Reconnecting…" : SESSION_LABELS[sessionState];
  elements.simulationStatus.textContent = label;
  elements.footerStatus.textContent = label;
  elements.stateIndicator.className = `state-indicator ${
    sessionState === "running" && !state.session.reconnecting ? "running" : state.busy || sessionState === "starting" || state.session.reconnecting ? "compiling" : sessionState === "error" ? "error" : "stopped"
  }`;

  renderRegisters();
  renderWatch();
  renderSerialStatus();
  elements.virtualTime.textContent = live || sessionState === "stopped"
    ? formatVirtualTime(state.board.virtualTimeNs) + (state.realTimeFactor ? ` (${state.realTimeFactor.toFixed(2)}× real time)` : "")
    : "—";
  // The pill can be narrow; the whole reading is in its tooltip.
  elements.virtualTime.parentElement.title = `Virtual time ${elements.virtualTime.textContent}: emulation time of the browser engine (not wall-clock time)`;

  const fault = live ? state.board.fault : null;
  elements.faultBadge.hidden = !fault;
  if (fault) {
    elements.faultBadge.textContent = `${fault.exception}${fault.bfar ? ` · BFAR ${fault.bfar}` : ""}`;
  }

  workspace.refreshStates();
  turnMotors();
  renderPinTable();
  updateWiringCheck();
  updateEditorStatus();
}

function renderToolbar() {
  const selection = workspace.selection;
  const part = selection?.kind === "part" ? findPart(history.diagram, selection.id) : null;
  const editable = part && CATALOG[part.type].kind !== "board";
  const group = selection?.kind === "group";
  elements.undoButton.disabled = !history.canUndo;
  elements.redoButton.disabled = !history.canRedo;
  elements.rotateButton.disabled = !editable;
  elements.duplicateButton.disabled = !(editable || (group && selection.parts.length > 0));
  elements.deleteButton.disabled = !(editable || selection?.kind === "wire" || group);
}

// ---------------------------------------------------------------------------
// Check wiring (an LED and the parts of the labs)
// ---------------------------------------------------------------------------

/** Whether the pin states are the running simulation's; if not, why, and what to do about it. */
function liveReading() {
  const { session, busy } = state;
  const wait = "Wait until the status shows Running; this check updates by itself.";
  if (session.reconnecting) {
    return { ok: false, reason: "the connection to the simulation is lost, and the page is reconnecting", next: "Wait for the reconnect; this check updates by itself." };
  }
  if (busy === "compiling") {
    return { ok: false, reason: "your code is being compiled", next: wait };
  }
  if (busy === "starting" || session.state === "starting") {
    return { ok: false, reason: "the simulation is starting", next: wait };
  }
  if (simulationLive()) {
    return { ok: true, halted: session.state === "paused" };
  }
  return {
    ok: false,
    reason: { stopped: "the simulation is stopped", error: "the simulation ended with an error" }[session.state] ?? "the simulation is not running",
    next: "Press Run. This check then shows what your code does with the pin.",
  };
}

/** The inspector's button for a part that "Check wiring" knows. */
function checkWiringButton(part) {
  const check = document.createElement("button");
  check.type = "button";
  check.id = "checkWiringButton";
  check.className = "check-button";
  check.textContent = "Check wiring";
  check.title = CATALOG[part.type].kind === "led" ? `Find out why ${part.id} is off, and what to do next` : `Check the wires of ${part.id}, and what to do next`;
  check.addEventListener("click", () => startWiringCheck(part.id));
  return check;
}

function startWiringCheck(id) {
  state.wiringCheck = { id, shown: null };
  updateWiringCheck();
  elements.wiringCheck.scrollIntoView({ block: "nearest" });
}

function stopWiringCheck() {
  state.wiringCheck = null;
  elements.wiringCheck.hidden = true;
  workspace.showMarks(null);
}

/** Checks again after every change of the circuit, the pins, or the session; the page changes only when the answer does. */
function updateWiringCheck() {
  const check = state.wiringCheck;
  if (!check) {
    return;
  }
  if (!findPart(history.diagram, check.id)) {
    stopWiringCheck();
    return;
  }
  const live = liveReading();
  const lcd = live.ok ? state.lcds.get(check.id) : null;
  const result = checkWiring(history.diagram, CATALOG, check.id, {
    circuit: state.circuit,
    pinStates: livePinStates(),
    live,
    pressed: state.pressed,
    pinPosition: (at) => workspace.pinPosition(at),
    analog: state.analog,
    evidence: state.evidence,
    lcd: lcd ? { ...lcd.snapshot(), rewired: lcd.rewired } : null,
    i2c: state.i2c.supported,
    distance: state.distance.supported ? state.distance.reports.get(check.id) ?? {} : null,
  });
  const shown = JSON.stringify(result);
  if (shown === check.shown) {
    return;
  }
  check.shown = shown;
  const panel = elements.wiringCheck;
  if (!panel.firstChild) {
    panel.innerHTML = `<header><strong class="check-title"></strong><button type="button" aria-label="Hide the wiring check">Hide</button></header>
      <div role="status"><p class="check-detail"></p><p class="check-next"></p></div>`;
    panel.querySelector("button").addEventListener("click", stopWiringCheck);
  }
  panel.hidden = false;
  panel.dataset.status = result.status;
  panel.querySelector(".check-title").textContent = result.title;
  panel.querySelector(".check-detail").textContent = result.detail;
  panel.querySelector(".check-next").textContent = `Next: ${result.next}`;
  workspace.showMarks(result);
}

// ---------------------------------------------------------------------------
// Selection panel
// ---------------------------------------------------------------------------

function componentLiveText(id) {
  const livePins = COMPONENT_PINS[id] ?? [];
  return simulationLive()
    ? livePins.map((gpio) => `${gpio}: ${pinText(gpio).label}`).join(" · ")
    : `Pins ${livePins.join(", ")} — run the simulation to see live values`;
}

/**
 * Updates only the live pin values of a selected board component. The panel
 * is not rebuilt, so its inputs (e.g. the die temperature) keep their value
 * and focus while simulator events stream in.
 */
function refreshSelectionLive() {
  const selection = workspace.selection;
  const live = elements.selectionPanel.querySelector(".component-live");
  if (selection?.kind === "component" && live) {
    live.textContent = componentLiveText(selection.id);
  }
  refreshPartLive?.();
}

/** Brings the controls of the part in the selection panel up to date after an edit, undo, or redo; null when it has none. */
let refreshPartControls = null;
/** Brings what the selected part shows of the running firmware (its lit segments) up to date as pins change; null when nothing. */
let refreshPartLive = null;

function renderSelectionPanel() {
  const panel = elements.selectionPanel;
  refreshPartControls = null;
  refreshPartLive = null;
  if (state.panelPress) { // its button goes away while it is held
    pressSwitch(state.panelPress, false);
  }
  if (state.turningPot || state.turningSensor || state.tiltedStick) { // its slider goes away before it was released: the part is back where it was
    state.turningPot = null;
    state.turningSensor = null;
    state.tiltedStick = null;
    reevaluateCircuit();
    workspace.refreshStates();
  }
  panel.replaceChildren();
  const selection = workspace.selection;
  if (!selection) {
    panel.textContent = "Select a part or wire. Click a pin to start a wire. Shift+click or Shift+drag selects several parts.";
    return;
  }
  if (selection.kind === "group") {
    const title = document.createElement("p");
    const strong = document.createElement("strong");
    const parts = selection.parts.length;
    const wires = selection.wires.length;
    strong.textContent = [parts && `${parts} part${parts === 1 ? "" : "s"}`, wires && `${wires} wire${wires === 1 ? "" : "s"}`].filter(Boolean).join(" and ") + " selected";
    title.append(strong);
    const list = document.createElement("p");
    list.className = "muted";
    list.textContent = selection.parts.join(", ");
    const hint = document.createElement("p");
    hint.className = "muted";
    hint.id = "groupHint";
    hint.textContent = "Drag a selected part to move them together · Arrows nudge 0.1 in (Shift: 1 in) · Ctrl+C / Ctrl+X / Ctrl+V · Ctrl+D duplicates · Delete removes · Shift+click adds or removes";
    panel.append(title, ...(parts ? [list] : []), hint);
    return;
  }
  if (selection.kind === "component") {
    const info = BOARD_PART.components[selection.id];
    if (!info) {
      return;
    }
    const title = document.createElement("p");
    title.innerHTML = `<strong></strong> <span class="status-chip"></span>`;
    title.querySelector("strong").textContent = info.title;
    const chip = title.querySelector(".status-chip");
    chip.dataset.status = info.status === "visual" ? "editor" : info.status === "provisional" ? "provisional" : "simulated";
    chip.textContent = { simulated: "simulated", visual: "visual only", provisional: "simulated · position provisional" }[info.status];
    panel.append(title);
    for (const line of info.lines) {
      const row = document.createElement("p");
      row.className = "muted";
      row.textContent = line;
      panel.append(row);
    }
    if (selection.id === "U1") {
      panel.append(temperatureControl());
    }
    if ((COMPONENT_PINS[selection.id] ?? []).length) {
      const live = document.createElement("p");
      live.className = "component-live";
      live.textContent = componentLiveText(selection.id);
      panel.append(live);
    }
    return;
  }
  if (selection.kind === "wire") {
    const connection = history.diagram.connections[selection.index];
    if (!connection) {
      return;
    }
    // The two pins by the names their tooltips use: the code speaks of PB4, not of board1:J1.7.
    const title = document.createElement("p");
    title.append(Object.assign(document.createElement("strong"), { textContent: "Wire" }));
    const ends = connection.slice(0, 2).map((endpoint) => Object.assign(document.createElement("p"), { className: "wire-pin", textContent: workspace.pinTitle(endpoint) }));
    const label = document.createElement("label");
    label.textContent = "Color ";
    const select = document.createElement("select");
    select.id = "wireColorSelect";
    for (const color of WIRE_COLORS) {
      const option = document.createElement("option");
      option.value = color;
      option.textContent = color;
      option.selected = color === connection[2];
      select.append(option);
    }
    select.addEventListener("change", () => workspace.setWireColor(select.value));
    label.append(select);
    const hint = document.createElement("p");
    hint.className = "muted";
    hint.textContent = "Drag any segment to reroute (the ends stay on their pins). Delete removes the wire.";
    panel.append(title, ...ends, label, hint);
    return;
  }
  const part = findPart(history.diagram, selection.id);
  if (!part) {
    return;
  }
  const definition = CATALOG[part.type];
  const title = document.createElement("p");
  title.innerHTML = `<strong></strong> <span class="status-chip"></span>`;
  title.querySelector("strong").textContent = `${part.id} · ${definition.title}`;
  const chip = title.querySelector(".status-chip");
  const MODEL_LABELS = {
    board: "simulated (browser engine)", potentiometer: "simulated (analog)", lcd1602: "simulated (HD44780)", "lcd1602-i2c": "simulated (PCF8574 + HD44780)", breadboard: "simulated (connections)",
    "h-bridge": "simulated (truth table)", "dc-motor": "simulated (average voltage)", servo: "simulated (pulse length)", buzzer: "simulated (tone)",
    ldr: "simulated (analog)", tmp36: "simulated (analog)", joystick: "simulated (analog + button)", encoder: "simulated (contacts + button)", keypad: "simulated (key matrix)", "distance-sensor": "simulated (echo time)", "dip-switch": "simulated (switches)",
  };
  chip.textContent = MODEL_LABELS[definition.kind] ?? (definition.status === "simulated" ? "simulated (logic level)" : "editor only");
  chip.dataset.status = definition.kind === "board" ? "simulated" : definition.status;
  const description = document.createElement("p");
  description.className = "muted";
  description.textContent = definition.description ?? "";
  panel.append(title, description);

  if (definition.kind === "logic-analyzer") {
    panel.append(...analyzerState(part));
  }
  if (definition.kind === "led") {
    panel.append(attrSelect(part, "color", ["red", "green", "blue", "yellow", "white", "orange"]), checkWiringButton(part));
    const led = state.circuit.leds[part.id];
    if (led?.warning) {
      const warning = document.createElement("p");
      warning.className = "warning";
      warning.textContent = led.warning;
      panel.append(warning);
    }
  } else if (definition.kind === "resistor") {
    const bands = document.createElement("p");
    bands.className = "muted";
    bands.id = "resistorBands";
    const control = attrSelect(part, "value", RESISTOR_VALUES, {
      title: "Resistance",
      format: formatOhms,
      same: (a, b) => parseOhms(a) !== null && parseOhms(a) === parseOhms(b),
      onShow: (value) => {
        const colors = resistorBands(value);
        bands.textContent = colors ? `Color bands: ${colors.join(", ")}` : "";
      },
    });
    const note = document.createElement("p");
    note.className = "muted";
    note.textContent = "The simulator works with logic levels: the value does not change an LED's brightness.";
    panel.append(control, bands, note);
  } else if (definition.kind === "potentiometer") {
    panel.append(potentiometerControl(part));
  } else if (definition.kind === "joystick") {
    panel.append(joystickControl(part));
  } else if (definition.kind === "encoder") {
    panel.append(encoderControl(part));
  } else if (definition.kind === "ldr" || definition.kind === "tmp36") {
    panel.append(sensorControl(part, SENSOR_CONTROLS[definition.kind]));
  } else if (definition.kind === "distance-sensor") {
    panel.append(distanceControl(part));
  } else if (definition.kind === "keypad") {
    panel.append(keypadControl(part));
  } else if (["dc-motor", "h-bridge", "servo"].includes(definition.kind)) {
    panel.append(motorState(part));
  } else if (definition.kind === "buzzer") {
    panel.append(...buzzerControls(part));
  } else if (definition.lights) {
    panel.append(...lightsControls(part));
  } else if (definition.kind === "dip-switch") {
    panel.append(dipSwitchControl(part));
  } else if (definition.kind === "lcd1602-i2c") {
    panel.append(...i2cLcdControls(part));
  }
  if (canCheckWiring(definition.kind) && definition.kind !== "led") { // an LED's is above its warning
    panel.append(checkWiringButton(part));
  }
}

/** An I2C LCD's address, and where it answers or what is wrong with its wiring. */
function i2cLcdControls(part) {
  const control = attrSelect(part, "address", Object.keys(I2C_LCD_ADDRESSES), {
    title: "I²C address",
    format: (value) => (I2C_LCD_ADDRESSES[value] ? `${value} (${I2C_LCD_ADDRESSES[value]})` : value),
    same: (a, b) => parseI2cAddress(a) !== null && parseI2cAddress(a) === parseI2cAddress(b),
  });
  const refreshAddress = refreshPartControls;
  const status = document.createElement("p");
  status.className = "component-live";
  status.id = "i2cLcdState";
  refreshPartLive = () => {
    const current = findPart(history.diagram, part.id);
    status.textContent = current ? i2cLcdLines(current).map((line) => (/[.]$/.test(line) ? line : `${line}.`)).join(" ") : "";
  };
  refreshPartControls = () => {
    refreshAddress();
    if (findPart(history.diagram, part.id)) {
      refreshPartLive();
    }
  };
  refreshPartLive();
  return [control, status];
}

const COMMON_TITLES = Object.freeze({ cathode: "common cathode (COM to GND)", anode: "common anode (COM to 3.3V)" });

/** A 7-segment display's, an LED matrix's or an RGB LED's common pin (and the display's color), and what is lit now. */
function lightsControls(part) {
  const definition = CATALOG[part.type];
  const refreshers = [];
  const titles = definition.commonTitles ?? COMMON_TITLES;
  const controls = [attrSelect(part, "common", COMMON_KINDS, { title: "Common pin", format: (kind) => titles[kind] ?? kind })];
  refreshers.push(refreshPartControls);
  if ("color" in definition.defaultAttrs) {
    controls.push(attrSelect(part, "color", Object.keys(LED_COLORS)));
    refreshers.push(refreshPartControls);
  }
  const lit = document.createElement("p");
  lit.className = "component-live";
  lit.id = "lightsState";
  const warning = document.createElement("p");
  warning.className = "warning";
  const showLit = () => {
    const lights = shownLights(part) ?? {};
    lit.textContent = !simulationLive()
      ? "Run the simulation to see what the firmware lights."
      : definition.readout ? `${litText(definition, lights)}.` : litText(definition, lights, "Nothing lit.");
    const warned = Object.values(state.circuit.lights?.[part.id] ?? {}).find((light) => light.warning);
    warning.textContent = simulationLive() && warned ? warned.warning : "";
    warning.hidden = !warning.textContent;
  };
  refreshPartControls = () => {
    if (!findPart(history.diagram, part.id)) {
      renderSelectionPanel();
      return;
    }
    for (const refresh of refreshers) {
      refresh();
    }
    showLit();
  };
  refreshPartLive = showLit;
  refreshPartControls();
  return [...controls, lit, warning];
}

/** A logic analyzer's wired channels with their level now, and the way to their signals. */
function analyzerState(part) {
  const box = document.createElement("div");
  box.className = "component-live";
  box.id = "analyzerState";
  const button = document.createElement("button");
  button.type = "button";
  button.id = "showSignalsButton";
  button.className = "check-button";
  button.textContent = "Show signals";
  button.addEventListener("click", () => {
    ownTab = "analyzer";
    selectConsoleTab("analyzer");
  });
  const show = () => {
    const channels = capture.view().channels.filter((channel) => channel.part === part.id);
    const wires = history.diagram.connections.flat();
    const live = simulationLive();
    const lines = channels.map(({ name, pins, trace }) => `${name}${pins.length ? ` (${pins.join(", ")})` : ""}${live ? `: ${{ 1: "HIGH", 0: "LOW" }[trace.levels.at(-1)] ?? "no level"}` : ""}`);
    if (!channels.length) {
      lines.push("Wire D0–D7 to the pins that you want to see.");
    } else if (!wires.includes(`${part.id}:GND`)) {
      lines.push("On a real board, wire GND too.");
    }
    if (box.childElementCount !== lines.length) {
      box.replaceChildren(...lines.map(() => document.createElement("p")));
    }
    lines.forEach((line, i) => {
      if (box.children[i].textContent !== line) {
        box.children[i].textContent = line;
      }
    });
  };
  refreshPartControls = () => (findPart(history.diagram, part.id) ? show() : renderSelectionPanel());
  refreshPartLive = show;
  show();
  return [box, button];
}

/** What a DC motor or a servo does now, or an H-bridge's inputs and outputs: lines that follow the running firmware. */
function motorState(part) {
  const { kind } = CATALOG[part.type];
  return liveLines("motorState", part, () => (kind === "dc-motor" ? motorLines(part.id) : kind === "servo" ? describeServo(servoNow(part.id)).lines : bridgeLines(part)));
}

/** Changes how the buzzers sound on this computer: every buzzer, in every project. */
function setSound(change) {
  Object.assign(state.sound, change);
  sound.volume = state.sound.muted ? 0 : state.sound.volume;
  try {
    browserStorage()?.setItem(SOUND_PREFS_KEY, JSON.stringify(state.sound));
  } catch {
    // Storage full or blocked: the setting holds for this page only.
  }
  workspace.refreshStates("buzzer");
  refreshPartControls?.();
}

/** Mutes this computer, or plays again: at the default volume if the slider was at 0. */
function toggleMute() {
  const off = state.sound.muted || state.sound.volume === 0;
  setSound({ muted: !off, volume: off ? state.sound.volume || DEFAULT_VOLUME : state.sound.volume });
}

/** What a buzzer does now, and how loud this computer plays it. */
function buzzerControls(part) {
  const lines = liveLines("buzzerState", part, () => buzzerNow(part.id).lines);
  const showLines = refreshPartControls;
  const label = document.createElement("label");
  label.className = "pot-control";
  label.append("Volume");
  const slider = document.createElement("input");
  slider.type = "range";
  slider.id = "buzzerVolume";
  slider.min = "0";
  slider.max = "100";
  slider.step = "5";
  slider.title = "How loud this computer plays the buzzers. It is not part of the circuit";
  const percent = document.createElement("output");
  percent.id = "buzzerVolumeValue";
  const mute = document.createElement("button");
  mute.type = "button";
  mute.id = "buzzerMute";
  mute.className = "check-button";
  refreshPartControls = () => {
    showLines();
    const { volume, muted } = state.sound;
    slider.value = String(volume);
    percent.textContent = muted ? "Muted" : `${volume}%`;
    mute.textContent = muted || volume === 0 ? "Unmute" : "Mute";
  };
  slider.addEventListener("input", () => setSound({ volume: Number(slider.value), muted: false }));
  mute.addEventListener("click", toggleMute);
  label.append(slider, percent);
  refreshPartControls();
  return [lines, label, mute];
}

/** Lines about a part that follow the running firmware. */
function liveLines(id, part, linesNow) {
  const box = document.createElement("div");
  box.className = "component-live";
  box.id = id;
  const show = () => {
    const lines = linesNow();
    if (box.childElementCount !== lines.length) {
      box.replaceChildren(...lines.map(() => document.createElement("p")));
    }
    lines.forEach((line, i) => {
      if (box.children[i].textContent !== line) {
        box.children[i].textContent = line;
      }
    });
  };
  refreshPartControls = () => (findPart(history.diagram, part.id) ? show() : renderSelectionPanel());
  refreshPartLive = show;
  show();
  return box;
}

/** Flips switch `n` (1–8) of a DIP switch: one undo step. */
function flipDipSwitch(id, n) {
  const part = findPart(history.diagram, id);
  if (!part || !(n >= 1 && n <= 8)) {
    return;
  }
  const states = dipStates(part);
  states[n - 1] = !states[n - 1];
  const next = states.map(Number).join("");
  workspace.execute(commands.setAttr(id, "switches", part.attrs.switches, next));
  if (simulationLive()) {
    log(`${id} switch ${n} ${states[n - 1] ? "ON" : "OFF"}`, "info", state.board.virtualTimeNs, { category: "input" });
  }
}

/** A DIP switch's eight positions as check boxes: ticked is ON. */
function dipSwitchControl(part) {
  const wrapper = document.createElement("fieldset");
  wrapper.className = "dip-control";
  wrapper.id = "dipSwitches";
  const legend = document.createElement("legend");
  legend.textContent = "Switches (ticked is ON)";
  wrapper.append(legend);
  const boxes = Array.from({ length: 8 }, (_, i) => {
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.dataset.switch = String(i + 1);
    box.setAttribute("aria-label", `${part.id} switch ${i + 1} ON`);
    box.addEventListener("change", () => flipDipSwitch(part.id, i + 1));
    label.append(box, String(i + 1));
    wrapper.append(label);
    return box;
  });
  refreshPartControls = () => {
    const current = findPart(history.diagram, part.id);
    if (!current) {
      renderSelectionPanel();
      return;
    }
    dipStates(current).forEach((on, i) => {
      boxes[i].checked = on;
    });
  };
  refreshPartControls();
  return wrapper;
}

/**
 * The slider of a photoresistor (light, on a log scale: 10 steps a decade) and of a
 * TMP36 (temperature): what it stores, its range, and how it reads.
 */
const SENSOR_CONTROLS = {
  ldr: {
    attr: "lux", id: "ldr", label: "Light", unit: "lux",
    min: Math.log10(LUX_LIMITS.min) * 10, max: Math.log10(LUX_LIMITS.max) * 10,
    toSlider: (lux) => Math.round(Math.log10(Math.min(LUX_LIMITS.max, Math.max(LUX_LIMITS.min, lux))) * 10),
    fromSlider: (step) => Number((10 ** (step / 10)).toPrecision(2)),
    format: formatLux,
    fallback: LUX_LIMITS.default,
    hint: "About 1 lux at night indoors, 100 to 500 lux in a lit room, 10,000 lux and more in daylight.",
  },
  tmp36: {
    attr: "celsius", id: "tmp36", label: "Temperature", unit: "°C",
    min: TMP36_LIMITS.min, max: TMP36_LIMITS.max,
    toSlider: (celsius) => Math.round(Math.min(TMP36_LIMITS.max, Math.max(TMP36_LIMITS.min, celsius))),
    fromSlider: (step) => step,
    format: (celsius) => `${celsius} °C`,
    fallback: TMP36_LIMITS.default,
    hint: "Room temperature is about 25 °C (0.75 V); a hand holding it gives a few degrees more.",
  },
};

/** The slider of a distance sensor. */
const DISTANCE_CONTROL = {
  attr: "distance", id: "distance", label: "Distance", unit: "cm",
  min: SONAR.minCm, max: SONAR.maxCm,
  toSlider: (cm) => Math.min(SONAR.maxCm, Math.max(SONAR.minCm, cm)),
  fromSlider: (step) => step,
  format: formatDistance,
  fallback: SONAR.defaultCm,
  readout: () => "",
};

const storedSensorValue = (part, spec) => {
  const value = Number(part.attrs?.[spec.attr] ?? spec.fallback);
  return Number.isFinite(value) ? value : spec.fallback;
};

/** Shows the light or temperature where the slider is now, and sends the new voltage during a run. Stored on release. */
function turnSensor(id, spec, value) {
  const part = findPart(history.diagram, id);
  state.turningSensor = part && storedSensorValue(part, spec) !== value ? { id, value } : null;
  reevaluateCircuit();
  workspace.refreshStates();
  renderPinTable();
  refreshPartControls?.();
}

/** Stores the value the slider was released at: one undo step per drag, none when it is back where it started. */
function releaseSensor(id, spec, value) {
  state.turningSensor = null;
  const part = findPart(history.diagram, id);
  if (part && storedSensorValue(part, spec) !== value) {
    workspace.execute(commands.setAttr(id, spec.attr, part.attrs[spec.attr], value));
  } else {
    reevaluateCircuit();
    workspace.refreshStates();
  }
}

/** A photoresistor's light, or a TMP36's temperature: the circuit follows the slider while it is dragged. */
function sensorControl(part, spec) {
  const wrapper = document.createElement("div");
  const label = document.createElement("label");
  label.className = "pot-control";
  label.append(spec.label);
  const slider = document.createElement("input");
  slider.type = "range";
  slider.id = `${spec.id}Slider`;
  slider.min = String(spec.min);
  slider.max = String(spec.max);
  slider.step = "1";
  slider.setAttribute("aria-label", `${part.id} ${spec.label.toLowerCase()} (${spec.unit})`);
  const shown = document.createElement("output");
  shown.id = `${spec.id}Value`;
  const readout = document.createElement("p");
  readout.className = "component-live";
  readout.id = `${spec.id}Readout`;
  const hint = document.createElement("p");
  hint.className = "muted";
  hint.textContent = spec.hint;
  refreshPartControls = () => {
    const current = findPart(history.diagram, part.id);
    if (!current) {
      renderSelectionPanel();
      return;
    }
    const value = state.turningSensor?.id === part.id ? state.turningSensor.value : storedSensorValue(current, spec);
    slider.value = String(spec.toSlider(value));
    shown.textContent = spec.format(value);
    if (spec.readout) {
      readout.textContent = spec.readout(current);
      return;
    }
    const sensor = state.analog.sensors?.[part.id];
    // A photoresistor's reason names the pins already ("2 kΩ at 100 lux → PE3 2.751 V").
    readout.textContent = !sensor ? "" : sensor.kind === "tmp36" && sensor.pins.length ? `${sensor.reason} → ${sensor.pins.join(", ")}` : sensor.reason;
  };
  slider.addEventListener("input", () => turnSensor(part.id, spec, spec.fromSlider(Number(slider.value))));
  slider.addEventListener("change", () => releaseSensor(part.id, spec, spec.fromSlider(Number(slider.value))));
  label.append(slider, shown);
  wrapper.append(label, readout, ...(spec.hint ? [hint] : []));
  refreshPartControls();
  return wrapper;
}

/** A distance sensor's slider, the box for nothing in range, and what the sensor does now. */
function distanceControl(part) {
  const wrapper = sensorControl(part, DISTANCE_CONTROL);
  const showSlider = refreshPartControls;
  const slider = wrapper.querySelector("input");
  const label = document.createElement("label");
  label.className = "check-line";
  const box = document.createElement("input");
  box.type = "checkbox";
  box.id = "distanceNothing";
  label.append(box, "Nothing in range");
  box.addEventListener("change", () => workspace.execute(commands.setAttr(part.id, "nothing", findPart(history.diagram, part.id)?.attrs.nothing, box.checked ? true : undefined)));
  const live = liveLines("distanceState", part, () => distanceNowInWords(findPart(history.diagram, part.id) ?? part).lines);
  const showLines = refreshPartControls;
  refreshPartControls = () => {
    showSlider();
    const current = findPart(history.diagram, part.id);
    if (current) {
      box.checked = distanceOf(current) === null;
      slider.disabled = box.checked;
      showLines();
    }
  };
  wrapper.querySelector(".component-live").replaceWith(label, live);
  refreshPartControls();
  return wrapper;
}

/** What a keypad is wired to, and the keys held now. */
function keypadControl(part) {
  const wrapper = document.createElement("div");
  const wiring = document.createElement("p");
  wiring.className = "muted";
  wiring.id = "keypadWiring";
  const held = document.createElement("p");
  held.className = "component-live";
  held.id = "keypadHeld";
  refreshPartControls = () => {
    if (!findPart(history.diagram, part.id)) {
      renderSelectionPanel();
      return;
    }
    const pins = gpiosOf(part);
    wiring.textContent = `Wiring: ${Object.entries(pins).map(([pin, gpios]) => `${pin} ${gpios.length ? gpios.join("/") : "—"}`).join(", ")}`;
    const keys = [...heldKeys(part.id)];
    held.textContent = simulationLive()
      ? (keys.length ? `Held: ${keys.join(" ")}` : "Hold a key on the keypad to press it.")
      : "Run the simulation, then hold a key on the keypad to press it.";
  };
  wrapper.append(wiring, held);
  refreshPartControls();
  return wrapper;
}

/** The board GPIOs on the net of each of a part's pins: a keypad's { R1: ["PE0"], ... }. */
function gpiosOf(part) {
  const nets = buildNets(history.diagram, CATALOG);
  const result = {};
  for (const pin of CATALOG[part.type].pins) {
    const root = nets.strong.find(`${part.id}:${pin.name}`);
    const gpios = new Set();
    for (const node of nets.nodes) {
      if (nets.strong.find(node) !== root) {
        continue;
      }
      const { partId, pin: name } = splitEndpoint(node);
      const role = CATALOG[findPart(history.diagram, partId).type].role?.(name);
      if (role?.kind === "gpio") {
        gpios.add(role.gpio);
      }
    }
    result[pin.name] = [...gpios].sort();
  }
  return result;
}

/** The contrast (whole percent) of an LCD now, or null when the voltage on its V0 is not known. */
function lcdContrastPercent(id) {
  const contrast = contrastOf(state.lcds.get(id)?.binding, state.analog);
  return contrast ? Math.round(contrast.level * 100) : null;
}

/** The slider's position for a stored one (a file may hold 33.5; the slider has whole percents). */
const sliderPosition = (part) => Math.round(potPosition(part));

/**
 * Shows a knob (pointer, percentage, voltage) where its slider is now, and sends that voltage during a run. Nothing is
 * stored. Back at the stored position the drag leaves nothing behind: a release there has no "change" event.
 */
function turnPotentiometer(id, position) {
  const part = findPart(history.diagram, id);
  state.turningPot = part && sliderPosition(part) !== position ? { id, position } : null;
  reevaluateCircuit();
  workspace.refreshStates();
  renderPinTable();
  refreshPartControls?.();
}

/** Stores the position a knob was released at: one undo step per drag, none when it is back where it started. */
function releasePotentiometer(id, position) {
  state.turningPot = null;
  const part = findPart(history.diagram, id);
  if (part && sliderPosition(part) !== position) {
    workspace.execute(commands.setAttr(id, "position", part.attrs.position, position));
  } else {
    reevaluateCircuit();
    workspace.refreshStates();
  }
}

/** Knob position slider: the circuit follows it while it is dragged; releasing it is one undoable edit. */
function potentiometerControl(part) {
  const wrapper = document.createElement("div");
  const label = document.createElement("label");
  label.className = "pot-control";
  label.append("Position");
  const slider = document.createElement("input");
  slider.type = "range";
  slider.id = "potPosition";
  slider.min = "0";
  slider.max = "100";
  slider.step = "1";
  slider.setAttribute("aria-label", `${part.id} knob position (percent)`);
  const percent = document.createElement("output");
  percent.id = "potPercent";
  const readout = document.createElement("p");
  readout.className = "component-live";
  readout.id = "potReadout";
  refreshPartControls = () => {
    const current = findPart(history.diagram, part.id);
    if (!current) { // the part is gone (its Add was undone)
      renderSelectionPanel();
      return;
    }
    const pot = state.analog.pots[part.id];
    const position = pot?.position ?? potPosition(current);
    slider.value = String(position);
    percent.textContent = `${position}%`;
    const targets = [
      ...(pot?.pins ?? []),
      ...(pot?.lcds ?? []).map((id) => `${id} V0 (contrast${lcdContrastPercent(id) === null ? "" : ` ${lcdContrastPercent(id)}%`})`),
    ];
    readout.textContent = pot ? `Wiper: ${pot.reason}${targets.length ? ` → ${targets.join(", ")}` : ""}` : "";
  };
  slider.addEventListener("input", () => turnPotentiometer(part.id, Number(slider.value)));
  slider.addEventListener("change", () => releasePotentiometer(part.id, Number(slider.value)));
  label.append(slider, percent);
  wrapper.append(label, readout);
  refreshPartControls();
  return wrapper;
}

/** Where a joystick's stick is now: tilted, or where it rests. */
function stickNow(part) {
  const { id, x, y } = state.tiltedStick ?? {};
  return id === part.id ? { x, y } : stickPosition(part);
}

/** Tilts a joystick's stick to { x, y } (percent), or lets it go (null): it is back where it rests. Nothing is stored. */
function tiltStick(id, tilt) {
  state.tiltedStick = tilt && findPart(history.diagram, id) ? { id, ...tilt } : null;
  reevaluateCircuit();
  workspace.refreshStates();
  renderPinTable();
  refreshPartControls?.();
}

/** One of a joystick's arrows, on the drawing or on the keyboard: it holds the stick all the way over, two of them diagonally. */
function leanStick(part, way, held) {
  const key = `${part.id}:${way}`;
  if (state.pressed.has(key) === held) {
    return; // a key that repeats
  }
  if (held) {
    state.pressed.add(key);
  } else {
    state.pressed.delete(key);
  }
  const [up, right, down, left] = STICK_WAYS.map((name) => state.pressed.has(`${part.id}:${name}`));
  const rest = stickPosition(part);
  const at = (low, high, middle) => (low === high ? middle : low ? 0 : 100);
  tiltStick(part.id, up || right || down || left ? { x: at(left, right, rest.x), y: at(up, down, rest.y) } : null);
}

/** Stores where a joystick's stick rests: one undo step, none when it does not move. */
function holdStick(id, { x, y }) {
  state.tiltedStick = null;
  const part = findPart(history.diagram, id);
  const rest = part && stickPosition(part);
  if (part && (rest.x !== x || rest.y !== y)) {
    workspace.execute(commands.batch(`Hold ${id} at X ${x}%, Y ${y}%`, [commands.setAttr(id, "x", part.attrs.x, x), commands.setAttr(id, "y", part.attrs.y, y)]));
  } else {
    tiltStick(id, null);
  }
}

/** Presses or lets go the button (SW) of a joystick or a rotary encoder, on the drawing or in the inspector. */
function pressSwitch(id, pressed) {
  state.panelPress = null;
  if (state.pressed.has(id) === pressed) {
    return;
  }
  if (pressed) {
    state.pressed.add(id);
  } else {
    state.pressed.delete(id);
  }
  log(`${id} SW ${pressed ? "pressed" : "released"}`, "info", state.board.virtualTimeNs, { category: "input" });
  reevaluateCircuit();
  workspace.refreshStates();
  refreshPartControls?.();
}

/** "VRx 1.650 V → PE3": an axis's voltage now, and where it goes. */
function axisText(id, pin) {
  const wiper = state.analog.pots[`${id} ${pin}`];
  if (!wiper) {
    return `${pin}: not evaluated`;
  }
  const targets = [...wiper.pins, ...wiper.lcds.map((lcd) => `${lcd} V0 (contrast)`)].join(", ");
  return `${pin} ${wiper.volts === null ? "no voltage" : `${wiper.volts.toFixed(3)} V`}${targets ? ` → ${targets}` : ", not on an ADC pin"}`;
}

/** "SW pressed: joined to GND → PE1". */
function switchText(id) {
  const part = findPart(history.diagram, id);
  const gpios = part ? gpiosOf(part).SW : [];
  const pressed = state.pressed.has(id);
  const grounded = state.analog.supplies?.[id]?.ground === 0;
  return `SW ${!pressed ? "released: open" : grounded ? "pressed: joined to GND" : "pressed, but the module's GND is not wired"}${gpios.length ? ` → ${gpios.join(", ")}` : ", not on a GPIO pin"}`;
}

/** What is wrong with a joystick's supply: open, or above what an ADC pin takes. */
function stickWarnings(id) {
  const { volts = null, ground = null } = state.analog.supplies?.[id] ?? {};
  if (volts === null || ground === null) {
    return ["Not powered: wire VCC to 3.3V and GND to GND"];
  }
  return volts > ADC_FULL_SCALE_VOLTS ? [`VCC is on ${volts} V: wire it to 3.3V. An axis can give more than the ADC's 3.3 V, which reads full scale here and can damage a real board`] : [];
}

/** "Press SW" in the inspector: the module's button is down while this one is held, by the mouse or the keyboard. */
function pressButton(part, id) {
  const press = document.createElement("button");
  press.type = "button";
  press.id = id;
  press.className = "check-button";
  press.textContent = "Press SW";
  press.title = "During a run: hold it to hold the module's button";
  const hold = (pressed) => {
    pressSwitch(part.id, pressed && simulationLive());
    state.panelPress = pressed && simulationLive() ? part.id : null;
  };
  press.addEventListener("pointerdown", (event) => {
    if (event.button === 0) {
      press.setPointerCapture(event.pointerId);
      hold(true);
    }
  });
  for (const type of ["pointerup", "pointercancel", "blur"]) {
    press.addEventListener(type, () => hold(false));
  }
  for (const [type, pressed] of [["keydown", true], ["keyup", false]]) {
    press.addEventListener(type, (event) => {
      if (event.key === " " || event.key === "Enter") {
        event.preventDefault();
        if (!event.repeat) {
          hold(pressed);
        }
      }
    });
  }
  return press;
}

/** Virtual time between two contact changes of a rotary encoder: a step takes four, 20 ms, a brisk turn by hand. */
const ENCODER_QUARTER_NS = 5_000_000;
/** Contact changes are sent ahead for about this long, so that a turned knob does not wait for the page at each of them. */
const CONTACTS_AHEAD_MS = 200;

/** Steps a rotary encoder has been turned in this run, clockwise positive. */
function stepsTurned(id) {
  return state.encoders.get(id)?.steps ?? 0;
}

/** "3 steps clockwise": how far an encoder is turned in this run. */
function turnedText(id) {
  const steps = stepsTurned(id);
  return steps === 0 ? "not turned" : `${Math.abs(steps)} step${Math.abs(steps) === 1 ? "" : "s"} ${steps > 0 ? "clockwise" : "counterclockwise"}`;
}

/**
 * Turns a rotary encoder by whole steps, clockwise positive. The knob is at most a turn's steps ahead of its contacts:
 * a simulation far slower than the hand must not get steps for minutes.
 */
function turnEncoder(id, steps) {
  if (!simulationLive()) {
    return;
  }
  const encoder = state.encoders.get(id) ?? { steps: 0, ahead: [], quarter: 0, turning: false, circuit: null };
  state.encoders.set(id, encoder);
  if (encoder.ahead.length + Math.abs(steps) <= ENCODER_DETENTS) {
    encoder.steps += steps;
    encoder.ahead.push(...Array(Math.abs(steps)).fill(Math.sign(steps)));
    log(`${id} turned ${Math.abs(steps)} step${Math.abs(steps) === 1 ? "" : "s"} ${steps > 0 ? "clockwise" : "counterclockwise"}`, "info", state.board.virtualTimeNs, { category: "input" });
  }
  workspace.refreshStates("encoder");
  refreshPartControls?.();
  turnContacts(id, encoder);
}

/**
 * Brings an encoder's contacts to where its knob is, one change after the other. The firmware must see them in their
 * order (it tells the direction by it) and ENCODER_QUARTER_NS of virtual time apart (it measures the speed by it), so the
 * simulation makes them itself, some ahead of the page. Every step goes on to its end: turned back half way, it would give
 * the firmware CLK's edge and no other for the way back. While the CPU is halted the contacts stay where they are, and go
 * on with the run (followEncoders()).
 */
async function turnContacts(id, encoder) {
  const { session } = state;
  if (encoder.turning) {
    return;
  }
  encoder.turning = true;
  const due = () => state.session === session && session.state === "running" && !session.reconnecting && findPart(history.diagram, id) && encoder.ahead.length > 0;
  for (let passed = true; passed && due();) {
    const contacts = nextContacts(id, encoder);
    const before = new Map(state.appliedDrives);
    encoder.circuit = history.diagram;
    let made;
    ({ passed, made } = await makeContacts(session, contacts));
    encoder.circuit = null;
    if (state.session !== session || !simulationLive()) {
      break;
    }
    for (const { quarter } of contacts.slice(0, made)) {
      encoder.quarter = quarter;
      if (quarter % ENCODER_QUARTERS === 0) { // at the next step
        encoder.ahead.shift();
      }
    }
    noteInputs(contacts.slice(0, made).flatMap(({ inputs }) => inputs), before);
    const applied = reevaluateCircuit();
    renderPinTable();
    refreshPartControls?.();
    await applied;
  }
  encoder.turning = false;
}

/**
 * The next contact changes of a turned encoder, as many as the simulation makes in CONTACTS_AHEAD_MS: [{ quarter, inputs }],
 * where the contacts are then and what that changes at the board's pins, as input changes ({ pin, level } or { links }).
 */
function nextContacts(id, { quarter, ahead }) {
  const inputs = circuitInputs();
  const pins = livePinStates();
  const most = Math.max(1, Math.floor((CONTACTS_AHEAD_MS * 1e6 * (state.realTimeFactor ?? 0)) / ENCODER_QUARTER_NS));
  const circuits = new Map(); // the contacts are the same again after each step
  const circuitAt = (at) => {
    const key = JSON.stringify(encoderContacts(at));
    if (!circuits.has(key)) {
      const circuit = evaluateCircuit(history.diagram, CATALOG, pins, { ...inputs, turned: new Map(inputs.turned).set(id, at) });
      circuits.set(key, { drives: drivesOf(circuit), links: JSON.stringify(circuit.links ?? []) });
    }
    return circuits.get(key);
  };
  const contacts = [];
  for (const way of ahead) {
    do {
      const [from, to] = [circuitAt(quarter), circuitAt(quarter + way)];
      const changed = [...new Set([...from.drives.keys(), ...to.drives.keys()])].filter((pin) => from.drives.get(pin) !== to.drives.get(pin));
      quarter += way;
      contacts.push({ quarter, inputs: [...changed.map((pin) => ({ pin, level: to.drives.get(pin) ?? "release" })), ...(from.links === to.links ? [] : [{ links: JSON.parse(to.links) }])] });
    } while (quarter % ENCODER_QUARTERS !== 0 && contacts.length < most);
    if (contacts.length >= most) {
      break;
    }
  }
  return contacts;
}

/** Has the simulation make the contact changes, ENCODER_QUARTER_NS of virtual time apart: how many it made, and whether the run went on. */
async function makeContacts(session, contacts) {
  const changes = contacts.map(({ inputs }) => inputs);
  try {
    return await api(`/api/sessions/${session.id}/wait`, { body: { ns: ENCODER_QUARTER_NS, changes } });
  } catch (error) {
    if (!(error instanceof TypeError) || isOver(session)) {
      return { passed: false, made: 0 };
    }
    // No answer: the connection is down. The run goes on with the changes once it is back, and then gets the last levels again.
    changes.flat().forEach((body) => session.unsent.add(inputKey(body)));
    reconnect(session);
    return { passed: false, made: changes.length };
  }
}

/** Notes input changes that the simulation has made by itself, as if sent now; `before`, the drives as they were known when it was asked to. */
function noteInputs(inputs, before) {
  for (const body of inputs) {
    state.session.inputs.set(inputKey(body), [body, "Encoder contacts"]);
    if (body.links !== undefined) {
      state.appliedLinks = JSON.stringify(body.links);
    }
  }
  for (const [pin, level] of new Map(inputs.filter(({ pin }) => pin).map(({ pin, level }) => [pin, level]))) {
    if (state.appliedDrives.get(pin) !== before.get(pin)) {
      state.appliedDrives.set(pin, null); // driven by something else meanwhile: which of the two came last is not known
    } else if (level === "release") {
      state.appliedDrives.delete(pin);
    } else {
      state.appliedDrives.set(pin, level);
    }
  }
}

/** Contacts are moving in a circuit that was edited since: what the edit changes at the pins waits until they are there. */
function waitsForContacts() {
  return [...state.encoders.values()].some(({ circuit }) => circuit && circuit !== history.diagram);
}

/** The run goes on: so do the encoders that were turned while it was halted. */
function followEncoders() {
  for (const [id, encoder] of state.encoders) {
    turnContacts(id, encoder);
  }
}

/** "CLK open: pulled up to + → PA2". */
function contactText(part, pin) {
  const closed = encoderContacts(state.encoders.get(part.id)?.quarter)[pin];
  const { volts = null, ground = null } = state.analog.supplies?.[part.id] ?? {};
  const gpios = gpiosOf(part)[pin];
  const now = closed ? (ground === 0 ? "closed: joined to GND" : "closed, but GND is not wired") : volts === null ? "open: + is not wired" : "open: pulled up to +";
  return `${pin} ${now}${gpios.length ? ` → ${gpios.join(", ")}` : ", not on a GPIO pin"}`;
}

/** What is wrong with a rotary encoder's supply. */
function encoderWarnings(id) {
  const { volts = null, ground = null } = state.analog.supplies?.[id] ?? {};
  return [
    ...(ground === null ? ["GND is not wired: neither the contacts nor the button join anything"] : []),
    ...(volts === null ? ["+ is not wired: wire it to 3.3V. It supplies the pull-ups of CLK and DT; without it, one contact pulls both LOW"] : []),
    ...(volts > ADC_FULL_SCALE_VOLTS ? [`+ is on ${volts} V and pulls CLK and DT up to it: wire it to 3.3V, the level of the board's pins`] : []),
  ];
}

/** A rotary encoder's controls: a button for one step each way, and its push button. They serve the keyboard as well. */
function encoderControl(part) {
  const wrapper = document.createElement("div");
  wrapper.id = "encoderControl";
  const step = (id, text, title, steps) => {
    const button = document.createElement("button");
    button.type = "button";
    button.id = id;
    button.className = "check-button";
    button.textContent = text;
    button.title = title;
    button.addEventListener("click", () => turnEncoder(part.id, steps));
    return button;
  };
  const left = step("encoderCcw", "↺ One step", "During a run: one step counterclockwise", -1);
  const right = step("encoderCw", "One step ↻", "During a run: one step clockwise", 1);
  const press = pressButton(part, "encoderPress");
  const buttons = document.createElement("div");
  buttons.className = "stick-buttons";
  buttons.append(left, right, press);
  const [turned, clk, dt, button] = ["encoderTurned", "encoderClk", "encoderDt", "encoderButton"].map((id) => Object.assign(document.createElement("p"), { id, className: "component-live" }));
  const warning = Object.assign(document.createElement("p"), { id: "encoderWarning", className: "warning" });
  const hint = Object.assign(document.createElement("p"), {
    className: "muted",
    textContent: "During a run, click CCW or CW beside the knob for one step, or drag the knob around for more. Click the knob to press SW, or hold it.",
  });
  refreshPartControls = () => {
    const current = findPart(history.diagram, part.id);
    if (!current) {
      renderSelectionPanel();
      return;
    }
    for (const control of [left, right, press]) {
      control.disabled = !simulationLive();
    }
    press.classList.toggle("is-held", state.pressed.has(part.id));
    turned.textContent = `Turned in this run: ${turnedText(part.id)}`;
    turned.dataset.ahead = String(state.encoders.get(part.id)?.ahead.length ?? 0); // steps the contacts still have to make
    clk.textContent = contactText(current, "CLK");
    dt.textContent = contactText(current, "DT");
    button.textContent = switchText(part.id);
    warning.textContent = encoderWarnings(part.id).map((line) => `${line}.`).join(" ");
    warning.hidden = !warning.textContent;
  };
  refreshPartLive = () => {
    if (press.disabled === simulationLive()) { // the run started or ended
      refreshPartControls?.();
    }
  };
  wrapper.append(buttons, turned, clk, dt, button, warning, hint);
  refreshPartControls();
  return wrapper;
}

/**
 * A joystick's controls: a slider for each axis, which holds the stick where it is left (one undo step), Centre, and
 * its button. The drawing's own stick springs back; these serve the keyboard, and a reading that has to stand still.
 */
function joystickControl(part) {
  const wrapper = document.createElement("div");
  wrapper.id = "joystickControl";
  const axes = Object.entries({ x: ["X (left–right)", "VRx"], y: ["Y (up–down)", "VRy"] }).map(([axis, [title, pin]]) => {
    const label = document.createElement("label");
    label.className = "pot-control";
    const slider = document.createElement("input");
    slider.type = "range";
    slider.id = `stick${axis.toUpperCase()}`;
    slider.min = "0";
    slider.max = "100";
    slider.step = "1";
    slider.setAttribute("aria-label", `${part.id} ${title} (percent)`);
    const percent = document.createElement("output");
    percent.id = `${slider.id}Percent`;
    label.append(title, slider, percent);
    const readout = document.createElement("p");
    readout.className = "component-live";
    readout.id = `${slider.id}Readout`;
    return { axis, pin, label, slider, percent, readout };
  });
  const asSet = () => Object.fromEntries(axes.map(({ axis, slider }) => [axis, Number(slider.value)]));
  for (const { slider } of axes) {
    slider.addEventListener("input", () => tiltStick(part.id, asSet()));
    slider.addEventListener("change", () => holdStick(part.id, asSet()));
  }
  const center = document.createElement("button");
  center.type = "button";
  center.id = "stickCenter";
  center.className = "check-button";
  center.textContent = "Centre";
  center.title = "Back to the centre: X 50%, Y 50%";
  center.addEventListener("click", () => holdStick(part.id, { x: 50, y: 50 }));
  const press = pressButton(part, "stickPress");
  const buttons = document.createElement("div");
  buttons.className = "stick-buttons";
  buttons.append(center, press);
  const button = document.createElement("p");
  button.className = "component-live";
  button.id = "stickButton";
  const warning = document.createElement("p");
  warning.className = "warning";
  warning.id = "stickWarning";
  const hint = document.createElement("p");
  hint.className = "muted";
  hint.textContent = "During a run, drag the stick on the drawing: it springs back when you let go. Click it to press SW, or hold it still and then drag to do both. The sliders hold the stick where you leave them.";
  refreshPartControls = () => {
    const current = findPart(history.diagram, part.id);
    if (!current) {
      renderSelectionPanel();
      return;
    }
    const now = stickNow(current);
    for (const { axis, pin, slider, percent, readout } of axes) {
      slider.value = String(now[axis]);
      percent.textContent = `${Math.round(now[axis])}%`;
      readout.textContent = axisText(part.id, pin);
    }
    const rest = stickPosition(current);
    center.disabled = rest.x === 50 && rest.y === 50;
    press.disabled = !simulationLive();
    press.classList.toggle("is-held", state.pressed.has(part.id));
    button.textContent = switchText(part.id);
    warning.textContent = stickWarnings(part.id).map((line) => `${line}.`).join(" ");
    warning.hidden = !warning.textContent;
  };
  refreshPartLive = () => {
    if (press.disabled === simulationLive()) { // the run started or ended
      refreshPartControls?.();
    }
  };
  wrapper.append(axes[0].label, axes[1].label, buttons, axes[0].readout, axes[1].readout, button, warning, hint);
  refreshPartControls();
  return wrapper;
}

/** Die temperature seen by the ADC's internal temperature sensor. */
function temperatureControl() {
  const label = document.createElement("label");
  label.textContent = "Die temperature (°C) ";
  const input = document.createElement("input");
  input.type = "number";
  input.id = "dieTemperature";
  input.min = "-40";
  input.max = "150";
  input.step = "0.5";
  input.value = String(state.dieCelsius);
  input.addEventListener("change", () => {
    const celsius = Number(input.value);
    if (!Number.isFinite(celsius) || celsius < -40 || celsius > 150) {
      input.value = String(state.dieCelsius);
      return;
    }
    state.dieCelsius = celsius;
    if (simulationLive()) {
      sendAnalog({ temperature: celsius });
    }
  });
  label.append(input);
  return label;
}

/** <option>s for a list of values, shown with `format`. */
function valueOptions(values, format = String) {
  return values.map((value) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = format(value);
    return option;
  });
}

/**
 * Chooses an attribute of a placed part. A saved value that is not in `values`
 * is listed as well, so that the choice never shows another one. `same`
 * compares two spellings of a value ("1k", "1000"); `onShow` follows the value.
 */
function attrSelect(part, key, values, { title = `${key[0].toUpperCase()}${key.slice(1)}`, format, same = (a, b) => a === b, onShow } = {}) {
  const label = document.createElement("label");
  label.textContent = `${title} `;
  const select = document.createElement("select");
  select.dataset.attr = key;
  refreshPartControls = () => {
    const current = findPart(history.diagram, part.id);
    if (!current) { // the part is gone (its Add was undone)
      renderSelectionPanel();
      return;
    }
    const value = current.attrs[key] ?? CATALOG[part.type].defaultAttrs[key];
    const listed = values.find((candidate) => same(candidate, value));
    select.replaceChildren(...valueOptions(listed === undefined ? [...values, value] : values, format));
    select.value = listed ?? value;
    onShow?.(value);
  };
  select.addEventListener("change", () => {
    const current = findPart(history.diagram, part.id);
    workspace.execute(commands.setAttr(part.id, key, current.attrs[key], select.value));
  });
  label.append(select);
  refreshPartControls();
  return label;
}

/** Pin table: on-board pins plus every board GPIO that is wired in the diagram. */
/** The analog source of an ADC-capable pin (see describeAnalogInput), or null. */
function analogInputOf(gpio) {
  const volts = state.analog.inputs[gpio];
  const applied = simulationLive() && volts !== undefined && state.appliedAnalog.get(gpio) === volts;
  return describeAnalogInput(gpio, state.analog, { applied });
}

// ---------------------------------------------------------------------------
// Register panel (registers.js): read by the orchestrator between steps
// ---------------------------------------------------------------------------

/** Tells the orchestrator whether the register panel is open: it reads the registers only then. */
function watchRegisters() {
  const { id } = state.session;
  if (!id) {
    return;
  }
  const open = elements.registerSection.open;
  api(`/api/sessions/${id}/registers`, { body: { open } }).catch((error) => {
    if (state.session.id === id && open) {
      log(`Registers could not be read: ${error.message}`, "warning", undefined, { category: "run" });
    }
  });
}

function renderRegisters() {
  const message = state.registers;
  if (!elements.registerSection.open) {
    return;
  }
  if (message?.error) {
    elements.registerStatus.textContent = message.error;
  } else if (message) {
    const when = formatVirtualTime(message.virtualTimeNs);
    elements.registerStatus.textContent = simulationLive()
      ? `Read at ${when} of virtual time, between two simulation steps. The panel never writes a register.`
      : `Last values, read at ${when} of virtual time.`;
  } else {
    elements.registerStatus.textContent = simulationLive()
      ? "Reading…"
      : "Run the firmware to read these registers. The panel never writes a register.";
  }
  const rows = [];
  let group = null;
  REGISTERS.forEach((register, index) => {
    if (register.group !== group) {
      group = register.group;
      const heading = document.createElement("tr");
      heading.className = "register-group";
      const cell = document.createElement("th");
      cell.colSpan = 2;
      cell.scope = "colgroup";
      cell.textContent = group;
      heading.append(cell);
      rows.push(heading);
    }
    const shown = message?.rows?.[index] ?? null;
    const row = document.createElement("tr");
    row.dataset.register = register.name;
    row.className = shown?.value === null || shown?.value === undefined ? "register-unread" : "";
    const name = document.createElement("td");
    name.textContent = register.name;
    const value = document.createElement("td");
    value.className = "register-value";
    value.textContent = shown ? shown.text : "—";
    row.title = [`${register.name} at 0x${register.address.toString(16).toUpperCase().padStart(8, "0")}`, register.about, shown?.reason].filter(Boolean).join("\n");
    row.append(name, value);
    rows.push(row);
  });
  elements.registerTable.replaceChildren(...rows);
}

// ---------------------------------------------------------------------------
// Watch panel (watch.js): variables of the built firmware, read between steps
// ---------------------------------------------------------------------------

/** The variables of the last successful build (variables.js), or none. */
function buildVariables() {
  return state.build?.elf?.variables ?? [];
}

/** Tells the orchestrator which variables to read: those watched, while the section is open. */
function watchVariables() {
  const { id } = state.session;
  if (!id) {
    return;
  }
  const keys = elements.watchSection.open ? [...state.watch.keys] : [];
  api(`/api/sessions/${id}/watch`, { body: { keys } }).then(({ watched }) => {
    if (state.session.id === id) {
      state.watch.accepted = watched;
      renderWatch();
    }
  }, (error) => {
    if (state.session.id === id && keys.length) {
      log(`Variables could not be read: ${error.message}`, "warning", undefined, { category: "run" });
    }
  });
}

/** The "Add a variable" list: the build's variables, by file; those that cannot be read say so. */
function renderWatchOptions() {
  const variables = buildVariables();
  const full = state.watch.keys.length >= MAX_WATCHED;
  const first = document.createElement("option");
  first.value = "";
  first.textContent = !state.build ? "Compile to list the firmware's variables"
    : !variables.length ? "No variables in this build"
      : full ? `At most ${MAX_WATCHED} at once: remove one first` : "Choose a variable…";
  const groups = new Map();
  for (const variable of variables) {
    const option = document.createElement("option");
    option.value = variable.key;
    option.textContent = `${variable.function ? `${variable.function}(): ` : ""}${variable.name} — ${variable.type}${variable.watchable ? "" : variable.function && variable.address === null ? " (local)" : " (can't be read)"}`;
    option.disabled = full || state.watch.keys.includes(variable.key);
    if (!groups.has(variable.file)) {
      const group = document.createElement("optgroup");
      group.label = variable.file;
      groups.set(variable.file, group);
    }
    groups.get(variable.file).append(option);
  }
  elements.watchAdd.replaceChildren(first, ...groups.values());
  elements.watchAdd.value = "";
  elements.watchAdd.disabled = !variables.length;
}

function renderWatch() {
  if (!elements.watchSection.open) {
    return;
  }
  const { message, accepted } = state.watch;
  const live = simulationLive();
  if (message?.error) {
    elements.watchStatus.textContent = message.error;
  } else if (message) {
    const when = formatVirtualTime(message.virtualTimeNs);
    elements.watchStatus.textContent = live
      ? `Read at ${when} of virtual time, between two simulation steps. Your code is not changed.`
      : `Last values, read at ${when} of virtual time.`;
  } else {
    elements.watchStatus.textContent = state.watch.keys.length
      ? (live ? "Reading…" : "Run the firmware to read them. Your code is not changed.")
      : "Choose a global or static variable of your code to see its value while the firmware runs. Your code is not changed.";
  }
  const variables = buildVariables();
  const rows = state.watch.keys.map((key) => {
    const variable = variables.find((v) => v.key === key) ?? null;
    const read = message?.values?.find((value) => value.key === key);
    const row = document.createElement("tr");
    row.dataset.variable = key;
    const name = document.createElement("td");
    name.textContent = variable?.function ? `${variable.function}(): ${variable.name}` : variable?.name ?? key.split(":").pop();
    name.title = variable
      ? [`${variable.type} ${variable.name}`, variable.address === null ? null : `at 0x${variable.address.toString(16).toUpperCase().padStart(8, "0")}`, `in ${variable.file}`].filter(Boolean).join(", ")
      : key;
    const value = document.createElement("td");
    value.className = "register-value";
    if (read) {
      value.textContent = read.text;
    } else {
      const notThisRun = variable?.watchable && live && accepted && !accepted.includes(key);
      value.textContent = notThisRun ? "Not read by this run: it was added from a newer build. Run again to read it." : watchStatus(variable, { running: live });
      value.classList.add("watch-status");
      row.className = "register-unread";
    }
    const remove = document.createElement("td");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "icon-button watch-remove";
    button.textContent = "×";
    button.setAttribute("aria-label", `Stop watching ${name.textContent}`);
    button.title = "Stop watching";
    button.addEventListener("click", () => {
      state.watch.keys = state.watch.keys.filter((k) => k !== key);
      renderWatchOptions();
      renderWatch();
      watchVariables();
    });
    remove.append(button);
    row.append(name, value, remove);
    return row;
  });
  elements.watchTable.replaceChildren(...rows);
}

function renderPinTable() {
  const live = simulationLive();
  const gpios = new Map([["PF0", "SW2"], ["PF1", "Red LED"], ["PF2", "Blue LED"], ["PF3", "Green LED"], ["PF4", "SW1"]]);
  for (const [from, to] of history.diagram.connections) {
    for (const endpoint of [from, to]) {
      const parsed = splitEndpoint(endpoint);
      const part = parsed && findPart(history.diagram, parsed.partId);
      if (part && CATALOG[part.type].kind === "board") {
        const role = BOARD_PART.role(parsed.pin);
        if (role?.kind === "gpio" && !gpios.has(role.gpio)) {
          gpios.set(role.gpio, `${parsed.pin} (wired)`);
        }
      }
    }
  }
  const rows = [...gpios].map(([gpio, role]) => {
    // An ADC input wired to a potentiometer shows its analog source, not the digital buffer state.
    const analog = analogInputOf(gpio);
    const { label, detail, pwm } = analog
      ? { label: analog.level, detail: analog.detail }
      : live ? pinText(gpio) : { label: "—", detail: "" };
    const row = document.createElement("tr");
    row.dataset.pin = gpio;
    row.className = analog ? (analog.level === "CONFLICT" ? "pin-conflict" : "pin-analog") : pwm ? "pin-pwm" : `pin-${label.toLowerCase()}`;
    for (const text of [gpio, role, label, detail]) {
      const cell = document.createElement("td");
      cell.textContent = text;
      row.append(cell);
    }
    return row;
  });
  elements.pinTable.replaceChildren(...rows);
}

function renderElfInfo(elf) {
  const hex = (value) => `0x${value.toString(16).toUpperCase().padStart(8, "0")}`;
  const entries = [
    ["Format", `${elf.class} ${elf.machine}`],
    ["Entry", `${hex(elf.entry)} (main)`],
    ["Initial SP", elf.symbols._estack !== null ? hex(elf.symbols._estack) : "—"],
    ...elf.sections.map((s) => [s.name, `${hex(s.address)} · ${s.size} B`]),
    ["File size", `${elf.bytes} B`],
  ];
  elements.elfInfo.replaceChildren(
    ...entries.flatMap(([term, value]) => {
      const dt = document.createElement("dt");
      dt.textContent = term;
      const dd = document.createElement("dd");
      dd.textContent = value;
      return [dt, dd];
    }),
  );
}

function renderCapabilities() {
  elements.capabilityList.replaceChildren(
    ...CAPABILITIES.map(({ name, status }) => {
      const item = document.createElement("li");
      item.className = `capability ${status}`;
      item.title = STATUS_LABELS[status];
      const dot = document.createElement("span");
      dot.className = "capability-dot";
      dot.setAttribute("aria-hidden", "true");
      const text = document.createElement("span");
      text.textContent = name;
      const tag = document.createElement("small");
      tag.textContent = status === "verified" ? "tested" : status === "unverified" ? "unverified" : "not modeled";
      item.append(dot, text, tag);
      return item;
    }),
  );
}

/**
 * A small drawing of a part for the library: the part's own artwork (as the
 * canvas draws it, with its default attributes) and its pins.
 */
function partPreview(type, attrs = {}) {
  const definition = CATALOG[type];
  const part = { id: "preview", type, left: 0, top: 0, rotate: 0, attrs: { ...structuredClone(definition.defaultAttrs ?? {}), ...attrs } };
  const { width, height } = definition.size;
  const pad = 3;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "library-preview");
  svg.setAttribute("viewBox", `${-pad} ${-pad} ${width + 2 * pad} ${height + 2 * pad}`);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  // The catalog's render() output is the same trusted markup the canvas uses.
  svg.innerHTML = definition.render(part, {}) +
    definition.pins.map((pin) => `<circle class="preview-pin" cx="${pin.x}" cy="${pin.y}" r="1.6" />`).join("");
  return svg;
}

/** The parts most circuits start with: large tiles above the library's list, as a parts kit lays them out. */
const COMMON_PARTS = Object.freeze(["led", "resistor", "pushbutton", "potentiometer"]);

/** The component library: search, the common parts as tiles, then every part grouped by category, each with its drawing and status. */
function renderLibrary() {
  const offered = LIBRARY.filter((type) => !CATALOG[type].needs || state[CATALOG[type].needs]?.supported);
  const search = document.createElement("input");
  search.id = "librarySearch";
  search.className = "library-search";
  search.type = "search";
  search.placeholder = "Search parts";
  search.setAttribute("aria-label", "Search parts");
  search.spellcheck = false;
  search.autocomplete = "off";
  const list = document.createElement("div");
  list.className = "library-list";
  const empty = document.createElement("p");
  empty.className = "library-empty";
  empty.textContent = `No part matches. Supported parts: ${offered.filter((type) => CATALOG[type].status === "simulated").map((type) => CATALOG[type].title).join(", ")}.`;
  empty.hidden = true;
  const items = [];
  const choices = new Map(offered.map((type) => [type, {}])); // attributes chosen here, for the parts added from now on
  const addFromLibrary = (type) => {
    setLibraryOpen(false);
    const part = workspace.addPart(type, choices.get(type));
    flashPart(part.id);
  };
  const quick = document.createElement("div");
  quick.className = "library-quick";
  quick.setAttribute("role", "group");
  quick.setAttribute("aria-label", "Common parts");
  for (const type of COMMON_PARTS) {
    const tile = document.createElement("button");
    tile.type = "button";
    tile.className = "library-tile";
    tile.dataset.type = type;
    tile.title = `Add a ${CATALOG[type].title.toLowerCase()}`;
    const name = document.createElement("span");
    name.textContent = CATALOG[type].title;
    tile.append(partPreview(type), name);
    tile.addEventListener("click", () => addFromLibrary(type));
    quick.append(tile);
  }
  for (const category of LIBRARY_CATEGORIES) {
    const types = offered.filter((type) => CATALOG[type].category === category);
    if (!types.length) {
      continue;
    }
    const heading = document.createElement("p");
    heading.className = "library-group";
    heading.textContent = category;
    list.append(heading);
    for (const type of types) {
      const definition = CATALOG[type];
      const button = document.createElement("button");
      button.type = "button";
      button.className = "library-item";
      button.dataset.type = type;
      button.dataset.search = `${definition.title} ${definition.kind} ${category} ${definition.description}`.toLowerCase();
      button.dataset.name = `${definition.title} ${definition.kind}`.toLowerCase();
      const text = document.createElement("span");
      text.className = "library-text";
      const name = document.createElement("strong");
      name.textContent = definition.title;
      const description = document.createElement("small");
      description.textContent = definition.description;
      text.append(name, description);
      const chip = document.createElement("span");
      chip.className = "status-chip";
      chip.dataset.status = definition.status;
      chip.textContent = definition.status === "simulated" ? "simulated" : "editor only";
      chip.title = definition.status === "simulated" ? "Behaviour comes from the simulator" : "Can be placed and wired; no electrical behaviour yet";
      button.append(partPreview(type), text, chip);
      const chosen = choices.get(type);
      button.addEventListener("click", () => addFromLibrary(type));
      heading.dataset.category = category;
      if (definition.kind === "resistor") {
        const row = document.createElement("div");
        row.className = "library-row";
        row.append(button, resistanceChoice((value) => {
          chosen.value = value;
          for (const node of [button, quick.querySelector(`[data-type="${type}"]`)]) {
            node?.querySelector(".library-preview").replaceWith(partPreview(type, chosen));
          }
        }));
        items.push({ button, row });
        list.append(row);
        continue;
      }
      items.push({ button, row: button });
      list.append(button);
    }
  }
  const foot = document.createElement("p");
  foot.className = "library-foot";
  foot.innerHTML = "Click a part to add it, then drag it into place. <kbd>A</kbd> opens this list; <kbd>↑</kbd> <kbd>↓</kbd> and <kbd>Enter</kbd> choose.";
  search.addEventListener("input", () => {
    const words = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    quick.hidden = words.length > 0; // the matches take the room while searching
    const shown = new Set();
    for (const { button, row } of items) {
      button.hidden = row.hidden = !words.every((word) => button.dataset.search.includes(word));
      if (!button.hidden) {
        shown.add(button.dataset.type);
      }
    }
    for (const heading of list.querySelectorAll(".library-group")) {
      heading.hidden = !offered.some((type) => CATALOG[type].category === heading.dataset.category && shown.has(type));
    }
    empty.hidden = shown.size > 0;
  });
  // Arrow keys move between the visible parts (and from the search box into the list). One handler, also when the list is made again.
  elements.partLibrary.onkeydown = (event) => {
    if ((event.key !== "ArrowDown" && event.key !== "ArrowUp") || event.target.matches("select")) {
      return; // in the resistance choice they change the value
    }
    const visible = items.map(({ button }) => button).filter((button) => !button.hidden);
    if (!visible.length) {
      return;
    }
    event.preventDefault();
    const index = visible.indexOf(document.activeElement);
    const next = event.key === "ArrowDown"
      ? visible[index + 1] ?? visible[0]
      : index <= 0 ? search : visible[index - 1];
    next.focus();
  };
  search.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      // A part named by the words comes first: "lcd" adds the LCD1602, not the knob whose description mentions its V0.
      const words = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const visible = items.map(({ button }) => button).filter((button) => !button.hidden);
      (visible.find((button) => words.every((word) => button.dataset.name.includes(word))) ?? visible[0])?.click();
    }
  });
  elements.partLibrary.replaceChildren(search, quick, list, empty, foot);
}

/** The resistance of the resistors added from now on, beside the library's resistor. */
function resistanceChoice(onChange) {
  const select = document.createElement("select");
  select.id = "newResistorValue";
  select.className = "library-choice";
  select.title = "Resistance of the resistor you add";
  select.setAttribute("aria-label", "Resistance of the resistor you add");
  select.append(...valueOptions(RESISTOR_VALUES, formatOhms));
  select.addEventListener("change", () => onChange(select.value));
  return select;
}

/** A short highlight on a part that was just added, so the eye finds it. */
function flashPart(id) {
  const node = elements.canvas.querySelector(`.part[data-part="${CSS.escape(id)}"]`);
  if (!node) {
    return;
  }
  node.classList.remove("just-added");
  void node.getBoundingClientRect();
  node.classList.add("just-added");
  setTimeout(() => node.classList.remove("just-added"), 1200);
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

async function api(path, options = {}) {
  const request = () => fetch(path, {
    method: options.body === undefined ? "GET" : "POST",
    headers: options.body === undefined ? {} : { "content-type": "application/json" },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  let response = await request();
  // A hosted preview can still answer 503 for a moment while it wakes from sleep (see index.html); reads are repeated.
  for (let tries = 0; response.status === 503 && options.body === undefined && tries < 10; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    response = await request();
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(body.error ?? `${response.status} ${response.statusText}`);
  }
  return body;
}

async function compile() {
  const files = currentFiles();
  const source = projectKey(files);
  state.busy = "compiling";
  render();
  log(`Compiling ${fileNames(files)} with the browser C compiler…`, "info", undefined, { category: "build" });
  try {
    const result = await api("/api/build", { body: { files } });
    showProblems(result.diagnostics ?? [], result.ok ? null : result.error, source);
    if (!result.ok) {
      state.build = null;
      renderWatchOptions();
      const summary = summarize(state.problems.list);
      // One error message; the compiler's own output folds under it (and every problem is in the Problems tab).
      log(`Build failed: ${result.error}${summary ? ` (${summary}; see Problems)` : ""}`, "error", undefined, { category: "build", details: compilerOutput(result.log) });
      selectConsoleTab("problems");
      // Show where the first error is, without taking focus from the button that was used.
      const first = state.problems.list.find((p) => p.severity === "error" && isNavigable(p, files.map((file) => file.name)));
      if (first && projectKey(currentFiles()) === source) {
        openFile(first.file);
        const { line } = problemRange(elements.editor.value, first.line, first.column);
        scrollEditorToLine(line);
        markProblemLine({ line, severity: "error" });
      }
      return false;
    }
    state.build = { id: result.buildId, source, elf: result.elf };
    renderElfInfo(result.elf);
    renderWatchOptions();
    const warnings = (result.diagnostics ?? []).filter((d) => d.severity === "warning").length;
    log(
      `Build succeeded in ${result.durationMs} ms: ${result.elf.bytes}-byte program for the browser engine` +
        (warnings ? `, ${warnings} warning(s)` : ""),
      warnings ? "warning" : "success",
      undefined,
      { category: "build", details: warnings ? compilerOutput(result.log) : null },
    );
    return true;
  } catch (error) {
    log(`Build request failed: ${error.message}`, "error", undefined, { category: "build" });
    return false;
  } finally {
    state.busy = null;
    render();
  }
}

/** One run. `lastId` is the number of the newest message received; `inputs` and `unsent`: see sendChange. */
function newSession(sessionState) {
  // source: the project key (projectKey) of the build this run was started from.
  return { id: null, state: sessionState, source: null, stream: null, lastId: 0, reconnecting: false, inputs: new Map(), unsent: new Set() };
}

function closeStream() {
  state.session.stream?.close();
  state.session.stream = null;
}

/** Follows the session's messages, from the first one this page has not received. Resolves to whether it connected. */
function openStream(session) {
  return new Promise((resolve) => {
    const stream = new EventSource(`/api/sessions/${session.id}/events?after=${session.lastId}`);
    session.stream = stream;
    stream.onopen = () => resolve(true);
    stream.onmessage = (message) => handleMessage(session.id, JSON.parse(message.data));
    stream.onerror = () => {
      stream.close();
      resolve(false);
      reconnect(session);
    };
  });
}

/** Whether nothing more is to come from `session`: it ended, or another run replaced it. */
function isOver(session) {
  return state.session !== session || ["stopped", "error"].includes(session.state);
}

/**
 * The connection broke (a network drop, a hosting proxy), but the run still
 * exists in the server. The page keeps what it shows, tries again until the
 * server answers, and then receives exactly the messages it missed.
 */
async function reconnect(session) {
  if (session.reconnecting || isOver(session)) {
    return;
  }
  session.reconnecting = true;
  closeStream();
  log("Connection to the simulator lost. Reconnecting to the same run…", "warning", undefined, { category: "run" });
  render();
  for (let wait = 500; ; wait = Math.min(2 * wait, 2_000)) {
    await new Promise((resolve) => setTimeout(resolve, wait));
    if (isOver(session)) {
      break;
    }
    const status = await fetch(`/api/sessions/${session.id}`, { signal: AbortSignal.timeout(10_000) }).then((response) => response.status, () => null);
    if (isOver(session)) {
      break;
    }
    if (status === 404) {
      session.state = "stopped";
      state.realTimeFactor = null;
      log("The simulation ended while this page was disconnected: the simulator was restarted, or another page started a run. Press Run to start again.", "error", undefined, { category: "run" });
      break;
    }
    if (status === 200 && await openStream(session)) {
      session.reconnecting = false;
      log("Reconnected to the same simulation.", "success", undefined, { category: "run" });
      for (const key of session.unsent) {
        session.unsent.delete(key);
        const [body, what] = session.inputs.get(key);
        if (body.analog || body.temperature !== undefined) {
          sendAnalog(body); // in line with the knob, which may be turning right now
        } else {
          sendChange(body, what);
        }
      }
      break;
    }
  }
  session.reconnecting = false;
  render();
}

async function startSession() {
  closeStream();
  state.board = createBoardState();
  persistence.reset();
  motion.reset();
  tones.reset();
  playing = false;
  sound.hush();
  servos.reset();
  timerSignals.reset();
  capture.reset();
  logicView.restart();
  followed = { diagram: null, revision: -1, pressed: "" }; // follow again, from the new run's pins
  state.appliedDrives.clear();
  state.appliedLinks = "[]";
  state.appliedAnalog.clear();
  state.distance.reports.clear();
  state.encoders.clear(); // at a detent, the contacts open
  analogSender.clear();
  switchesSent = Promise.resolve(); // never wait for an unanswered request of an earlier run
  serialSent = Promise.resolve();
  state.serial.board = null;
  state.serial.opened = false;
  forgetUnsupported();
  state.serial.screen.clear(); // a new run starts with a clean terminal
  renderSerialScreen();
  syncLcds({ restart: true });
  state.evidence.reset();
  state.busy = "starting";
  const session = newSession("starting");
  session.source = state.build.source;
  state.session = session;
  render();
  log("Loading the program into the browser engine…", "info", undefined, { category: "run" });
  if ([null, "analyzer"].includes(ownTab) && compileChannels(history.diagram, CATALOG).list.length) {
    selectConsoleTab("analyzer"); // a wired analyzer is there to be looked at, unless the student chose another tab
  }
  try {
    // Apply the circuit's inputs before the CPU runs (wired drives, potentiometers, die temperature).
    reevaluateCircuit();
    const drives = {};
    for (const [gpio, input] of Object.entries(state.circuit.boardInputs)) {
      if (input.level !== null) {
        drives[gpio] = input.level ? "high" : "low";
        state.appliedDrives.set(gpio, drives[gpio]);
      }
    }
    const links = state.circuit.links ?? [];
    state.appliedLinks = JSON.stringify(links);
    const i2c = state.i2c.supported ? i2cDevices() : [];
    state.i2c.applied = JSON.stringify(i2c);
    const distance = state.distance.supported ? distanceSensors() : [];
    state.distance.applied = JSON.stringify(distance);
    const analog = { ...state.analog.inputs };
    for (const [gpio, volts] of Object.entries(analog)) {
      state.appliedAnalog.set(gpio, volts);
    }
    const inputs = { drives, ...(links.length ? { links } : {}), ...(i2c.length ? { i2c } : {}), ...(distance.length ? { distance } : {}), analog, temperature: state.dieCelsius, ...(state.serial.supported ? { serial: { baud: state.serial.baud } } : {}) };
    const { sessionId } = await api("/api/sessions", { body: { buildId: state.build.id, autoRun: true, inputs } });
    session.id = sessionId;
    state.registers = null;
    state.watch.message = null;
    state.watch.accepted = null;
    if (session.state === "stopped") {
      await control("stop"); // Stop was pressed before the server had answered
    } else {
      openStream(session);
      watchRegisters();
      watchVariables();
    }
  } catch (error) {
    session.state = "error";
    log(`Could not start the simulation: ${error.message}`, "error", undefined, { category: "run" });
  } finally {
    state.busy = null;
    render();
  }
}

async function run() {
  if (history.diagram.parts.some((part) => CATALOG[part.type].kind === "buzzer")) {
    sound.unlock(); // first, while the browser sees the click or the key press
  }
  if (state.session.state === "paused" && !runChanged()) {
    await control("run");
    return;
  }
  if (!buildIsCurrent()) {
    // A run that goes on keeps going when the edited code does not compile; the Problems tab shows why, and Run
    // stays available for the corrected code.
    if (!(await compile())) {
      return;
    }
  }
  if (simulationLive()) {
    // Run with edited code during a run (built by this click or by an earlier Compile): this run ends, the new
    // build starts.
    await stop();
  }
  await startSession();
}

async function control(action) {
  if (!state.session.id) {
    return;
  }
  try {
    await api(`/api/sessions/${state.session.id}/control`, { body: { action } });
  } catch (error) {
    log(`${action} failed: ${error.message}`, "error", undefined, { category: "run" });
  }
}

async function stop() {
  const session = state.session;
  // A knob let go, or a temperature typed, just before: the server refuses a voltage that reaches it after the stop. What
  // still waits is dropped; what is on its way is answered first (within a step; not waited for when the connection hangs).
  await Promise.race([analogSender.clear(), new Promise((resolve) => setTimeout(resolve, 1_000))]);
  if (state.session !== session) {
    return;
  }
  await control("stop");
  // The session reports "stopped" on its event stream before this request is answered, which
  // enables Run: a new session may have started meanwhile. That one is not this stop's to end.
  if (state.session !== session) {
    return;
  }
  closeStream();
  state.session.state = "stopped";
  state.session.reconnecting = false;
  state.appliedDrives.clear();
  state.appliedLinks = "[]";
  playBuzzers();
  render();
}

/** Resolves when the last SW1/SW2 change has been answered. */
let switchesSent = Promise.resolve();

/**
 * Sends SW1/SW2 changes one at a time. Requests sent together can arrive in
 * either order, and a release handled before its press leaves the switch down.
 */
function sendInput(name, pressed) {
  const sessionId = state.session.id;
  if (!sessionId) {
    return;
  }
  switchesSent = switchesSent.then(async () => {
    if (state.session.id !== sessionId || !simulationLive()) {
      return; // that run ended while this change waited
    }
    await sendChange({ input: name, pressed }, `Input ${name}`);
  });
}

function drivePin(pin, level) {
  return sendChange({ pin, level }, `External drive ${pin}=${level}`);
}

/** What an input change is about: its newest value replaces the one before. */
const inputKey = (body) => body.input ?? body.pin ?? body.analog ?? (body.links !== undefined ? "links" : body.i2c !== undefined ? "i2c" : body.distance !== undefined ? "distance" : "temperature");

/**
 * Sends a change of one input (a switch, a driven pin, a voltage, the
 * temperature). When the connection is down, the newest change of each input
 * is sent once the page is connected again, so that no switch stays pressed.
 */
async function sendChange(body, what) {
  const { session } = state;
  if (!session.id) {
    return;
  }
  const key = inputKey(body);
  session.inputs.set(key, [body, what]);
  if (session.reconnecting) {
    session.unsent.add(key);
    return;
  }
  try {
    await api(`/api/sessions/${session.id}/input`, { body });
  } catch (error) {
    if (error instanceof TypeError && !isOver(session)) { // no answer: fetch's network error
      session.unsent.add(key);
      reconnect(session);
      return;
    }
    log(`${what} failed: ${error.message}`, "error", undefined, { category: "input" });
  }
}

// ---------------------------------------------------------------------------
// Serial terminal (browser edition): UART0, as PuTTY on the LaunchPad's USB port
// ---------------------------------------------------------------------------

/** The tab the output panel shows: console, problems, events or serial. */
let consoleTab = "console";

/** Shows the Serial tab when the simulator has a terminal on UART0 (the browser edition; the server edition has none). */
function enableSerial(info) {
  state.serial.supported = Array.isArray(info?.ports) && info.ports.includes("UART0");
  elements.serialTab.hidden = !state.serial.supported;
  elements.serialBaud.replaceChildren(...BAUD_RATES.map((baud) => new Option(formatBaud(baud), String(baud))));
  elements.serialBaud.value = String(state.serial.baud);
  elements.serialEcho.checked = state.serial.echo;
  renderSerialStatus();
}

function saveSerialPrefs() {
  try {
    browserStorage()?.setItem(SERIAL_PREFS_KEY, JSON.stringify({ baud: state.serial.baud, echo: state.serial.echo }));
  } catch {
    // Storage full or blocked: the setting holds for this page only.
  }
}

/** The settings line: the board's UART0 against the terminal's, and what to do when they differ. */
function renderSerialStatus() {
  const { board, baud } = state.serial;
  let text;
  let level = "info";
  if (!board?.enabled) {
    text = simulationLive() ? "Waiting for the program to turn UART0 on (UARTCTL UARTEN)." : "Run the program to use the terminal.";
  } else if (!board.baud) {
    text = "UART0 is on but has no baud rate: IBRD was 0 when LCRH was last written.";
    level = "warning";
  } else {
    const mismatch = settingsMismatch(board, baud, BAUD_RATES);
    text = `UART0: ${formatBaud(board.baud)} baud, ${board.format}`;
    if (mismatch) {
      text += `, ${mismatch}: text comes out garbled, as in PuTTY`;
      level = "warning";
    }
  }
  if (elements.serialStatus.textContent !== text) {
    elements.serialStatus.textContent = text;
    elements.serialStatus.title = text;
  }
  elements.serialStatus.dataset.level = level;
}

let serialFrame = false;
function scheduleSerialRender() {
  if (!serialFrame) {
    serialFrame = true;
    requestAnimationFrame(() => {
      serialFrame = false;
      renderSerialScreen();
    });
  }
}

/** The screen's text, with the cursor on the character under it; follows the newest line unless scrolled up. */
function renderSerialScreen() {
  const { screen } = state.serial;
  const node = elements.serialScreen;
  const following = node.scrollTop + node.clientHeight >= node.scrollHeight - 4;
  const text = (lines) => lines.map((line) => line.join("")).join("\n");
  const line = screen.lines[screen.row];
  const before = text(screen.lines.slice(0, screen.row)) + (screen.row ? "\n" : "") + line.slice(0, screen.col).join("") + " ".repeat(Math.max(0, screen.col - line.length));
  const after = line.slice(screen.col + 1).join("") + (screen.row < screen.lines.length - 1 ? `\n${text(screen.lines.slice(screen.row + 1))}` : "");
  const cursor = document.createElement("span");
  cursor.className = "serial-cursor";
  cursor.textContent = line[screen.col] ?? " ";
  node.replaceChildren(before, cursor, after);
  node.dataset.empty = String(screen.empty);
  if (following) {
    node.scrollTop = node.scrollHeight;
  }
}

/** New output: shown now if the Serial tab is in view, else marked on the tab. */
function serialOutput(bytes) {
  state.serial.screen.write(bytes);
  serialShown();
}

function serialShown() {
  scheduleSerialRender();
  if (!(shell.consoleOpen && consoleTab === "serial")) {
    elements.serialUnread.hidden = false;
  }
}

/** Resolves when the last terminal input has been answered: characters go one request at a time, in order. */
let serialSent = Promise.resolve();

function sendSerial(body) {
  const { session } = state;
  serialSent = serialSent.then(async () => {
    if (state.session !== session || !simulationLive()) {
      return; // that run ended meanwhile
    }
    try {
      await api(`/api/sessions/${session.id}/input`, { body: { serial: "UART0", ...body } });
    } catch (error) {
      log(`Serial terminal: ${error.message}`, "error", undefined, { category: "input" });
    }
  });
}

/** Keys and pasted text go to the board as PuTTY sends them, each at once; with local echo, they show as typed. */
function typeToBoard(bytes) {
  if (!state.session.id || !simulationLive()) {
    elements.serialStatus.textContent = "Run the program first: the terminal talks to the board while it runs.";
    elements.serialStatus.dataset.level = "warning";
    return;
  }
  if (state.serial.echo) {
    state.serial.screen.echo(bytes);
    serialShown();
  } else {
    state.serial.screen.typed = 0; // not on the screen, so a later Backspace must not erase what is
  }
  for (let n = 0; n < bytes.length; n += 4096) {
    sendSerial({ bytes: bytes.slice(n, n + 4096) });
  }
}

// ---------------------------------------------------------------------------
// Event handling
// ---------------------------------------------------------------------------

function describeEvent(event) {
  switch (event.type) {
  case "clock-gate-changed":
    return [`SYSCTL: ${event.peripheral} clock ${event.enabled ? "enabled" : "disabled"}`, "info"];
  case "digital-pin-changed": {
    if (event.pwm) {
      return [`${event.pin.pinId} → PWM at ${frequencyText(event.pwm.periodNs)} (${timerName(event.source)} output)`, "info"];
    }
    if (event.state === "floating" && event.drive === "none") {
      return null;
    }
    const { label, detail } = describePin({ pins: { x: event } }, "x");
    return [`${event.pin.pinId} → ${label} (${detail})`, event.level === 1 ? "success" : "info"];
  }
  case "bus-fault":
    return [`Bus fault: ${event.access} of ${event.address} — ${event.reason}`, "error"];
  case "cpu-fault":
    return [`CPU entered ${event.exception} (PC ${event.pc}, CFSR ${event.cfsr}, HFSR ${event.hfsr}${event.bfar ? `, BFAR ${event.bfar}` : ""})`, "error"];
  case "commit-protected-write-ignored":
    return [`${event.peripheral} ${event.register}: bits ${event.bits} not committed — ${event.reason}`, "warning"];
  case "locked-register-write-ignored":
    return [`${event.peripheral} ${event.register} write ignored: GPIOLOCK is locked`, "warning"];
  case "floating-input-read":
    return [`${event.peripheral}: read of floating input bits ${event.bits} (${event.reason})`, "warning"];
  case "adc-input-warning":
    return [`${event.peripheral}: ${event.detail}`, "warning"];
  case "interrupt-line-changed":
    return [`${event.peripheral} interrupt ${event.asserted ? "asserted" : "cleared"}${event.asserted ? ` (MIS ${event.mis})` : ""}`, "info"];
  case "pin-changes-summarized":
    return [event.detail, "warning"];
  case "uart-configured":
    return event.enabled
      ? [`${event.peripheral} on: ${event.baud ? `${formatBaud(event.baud)} baud` : "no baud rate"} (IBRD ${event.ibrd}, FBRD ${event.fbrd}, ${(event.clockHz / 1e6).toFixed(0)} MHz clock), ${event.format}, FIFOs ${event.fifos ? "on" : "off"}${event.loopback ? ", loopback" : ""}`, "info"]
      : [`${event.peripheral} off`, "info"];
  case "i2c-configured":
    return [`${event.peripheral} sends: SCL at ${Number((event.sclHz / 1000).toPrecision(4))} kHz (MTPR ${event.mtpr}, ${(event.clockHz / 1e6).toFixed(0)} MHz clock)`, "info"];
  case "qei-configured": {
    const module = event.peripheral.slice(-1);
    const edges = event.bothPhases ? `every edge of PhA${module} and PhB${module}` : `every edge of PhA${module}`;
    return [`${event.peripheral} on: counts ${edges}, position 0 to ${event.maxPosition}${event.indexReset ? `, back to 0 at a pulse of IDX${module}` : ""}`, "info"];
  }
  case "qei-velocity-configured":
    return [`${event.peripheral} measures the speed: the edges in every ${Number((event.periodNs / 1e6).toPrecision(4))} ms${event.predivider > 1 ? `, divided by ${event.predivider}` : ""} (LOAD ${event.load}, ${(event.clockHz / 1e6).toFixed(0)} MHz clock)`, "info"];
  case "uart-warning":
  case "i2c-warning":
  case "qei-warning":
  case "timer-warning":
    return [event.detail, "warning"];
  default:
    return null;
  }
}

/** Hardware that the simulator does not have: one row for each piece of it, which grows with every other access. */
const unsupported = new UnsupportedHardware({
  browserHas: (module) => (module === "UART0" && !state.serial.supported) || (module === "I2C0" && !state.i2c.supported),
});
const unsupportedRows = new Map();
function forgetUnsupported() {
  unsupported.reset();
  unsupportedRows.clear();
}
function reportUnsupported(event) {
  const row = unsupported.add(event);
  if (!row) {
    return;
  }
  const { key, level, message, file, line, accesses, details } = row;
  const detailsLabel = `Each access (${accesses})`;
  const shown = unsupportedRows.get(key);
  if (shown) {
    Object.assign(shown, { message, details, detailsLabel });
    scheduleConsole();
    return;
  }
  unsupportedRows.set(key, log(message, level, event.virtualTimeNs, { category: "peripheral", key, details, detailsLabel, place: line ? { file, line } : null }));
}

let refreshScheduled = false;
function scheduleRefresh() {
  if (refreshScheduled) {
    return;
  }
  refreshScheduled = true;
  requestAnimationFrame(() => {
    refreshScheduled = false;
    reevaluateCircuit();
    render();
    refreshSelectionLive();
    if (consoleTab === "analyzer") {
      logicView.draw();
    }
  });
}

function handleMessage(sessionId, message) {
  if (state.session.id !== sessionId || message.id <= state.session.lastId) {
    return; // of an earlier run, or already received
  }
  state.session.lastId = message.id;
  if (message.type === "registers") {
    // Several a second while the panel is open: shown in the panel, not in the event log.
    state.registers = message;
    renderRegisters();
    return;
  }
  if (message.type === "watch") {
    state.watch.message = message;
    renderWatch();
    return;
  }
  recordEvent(message);

  switch (message.type) {
  case "session-status": {
    const previous = state.session.state;
    state.session.state = message.state;
    if (message.virtualTimeNs !== undefined && BigInt(message.virtualTimeNs) > BigInt(state.board.virtualTimeNs)) {
      state.board.virtualTimeNs = message.virtualTimeNs;
      persistence.advance(Number(message.virtualTimeNs));
      motion.advance(Number(message.virtualTimeNs));
      tones.advance(Number(message.virtualTimeNs));
      servos.advance(Number(message.virtualTimeNs));
      timerSignals.advance(Number(message.virtualTimeNs));
      capture.advance(Number(message.virtualTimeNs));
    }
    state.realTimeFactor = message.state === "running" ? message.realTimeFactor ?? state.realTimeFactor : null;
    if (message.message) {
      log(message.message, message.state === "error" ? "error" : "info", message.virtualTimeNs, { category: "run" });
    } else if (previous !== message.state && message.state === "running") {
      log("CPU running.", "success", message.virtualTimeNs, { category: "run" });
    } else if (previous !== message.state && message.state === "paused") {
      log("CPU halted.", "info", message.virtualTimeNs, { category: "run" });
    }
    if (message.state === "running") {
      followEncoders();
    }
    if (message.state === "stopped" || message.state === "error") {
      closeStream();
      state.appliedDrives.clear();
      state.appliedLinks = "[]";
    }
    break;
  }
  case "simulator-event": {
    const event = message.event;
    const before = state.board.pins[event.pin?.pinId];
    applyEvent(state.board, event);
    if (event.type === "pin-changes-summarized") {
      tones.reportedInPart(event.pin.pinId);
    }
    if (event.type === "digital-pin-changed" || event.type === "port-snapshot") {
      const at = Number(event.virtualTimeNs ?? state.board.virtualTimeNs);
      persistence.changed(at, state.board.pins);
      motion.changed(at, state.board.pins);
      tones.changed(at, state.board.pins);
      servos.changed(at, state.board.pins);
      if (event.pin) {
        timerSignals.changed(event.pin.pinId, event, at);
      } else {
        timerSignals.restart(event.pins, at);
      }
      capture.changed(at, state.board.pins, event.skipped ? { pin: event.pin.pinId, count: event.skipped } : null);
    }
    if (event.type === "distance-sensor") {
      state.distance.reports.set(event.partId, { ...state.distance.reports.get(event.partId), [event.result]: event });
    }
    feedLcds(event);
    state.evidence.handleEvent(event);
    if (event.type === "uart-output") {
      serialOutput(event.bytes);
      break; // shown in the Serial tab, not in the console
    }
    if (event.type === "uart-configured") {
      state.serial.board = event;
      renderSerialStatus();
      if (event.enabled && state.serial.supported && !state.serial.opened) {
        state.serial.opened = true; // once a run: the terminal is where this program is used
        selectConsoleTab("serial");
      }
    }
    if (UNSUPPORTED_EVENTS.has(event.type)) {
      reportUnsupported(event);
      break;
    }
    // The console names a timer's PWM signal once, as it begins on the pin: each edge would leave room for nothing else.
    const described = event.pwm && before?.pwm && event.source === before.source ? null : describeEvent(event);
    if (described) {
      log(described[0], described[1], event.virtualTimeNs, {
        category: event.type === "digital-pin-changed" ? "gpio" : "peripheral",
        key: event.pin?.pinId ?? event.peripheral ?? null,
      });
    }
    break;
  }
  case "mcu-reset":
    forgetUnsupported();
    log("MCU reset: peripherals at reset values, CPU restarts from the vector table.", "info", message.virtualTimeNs, { category: "run" });
    tones.reportedInFull();
    state.evidence.reset();
    state.lcds.forEach((lcd) => { lcd.rewired = false; }); // the program starts them again
    state.serial.board = null; // UART0 is off until the program turns it on again; the screen stays, as PuTTY's
    renderSerialStatus();
    break;
  case "board-input":
    log(`${message.input} ${message.pressed ? "pressed" : "released"}`, "info", message.virtualTimeNs, { category: "input" });
    break;
  case "analog-input":
    log(`External circuit applies ${message.volts === null ? "nothing (disconnected)" : `${message.volts.toFixed(3)} V`} to ${message.pin}`, "info", message.virtualTimeNs, { category: "input", key: message.pin });
    break;
  case "die-temperature":
    log(`Die temperature set to ${message.celsius} °C`, "info", message.virtualTimeNs, { category: "input" });
    break;
  case "external-drive":
    if (!message.timed) { // the contacts of a turned encoder: its own line says what was done, the pins' lines what came of it
      log(`External circuit drives ${message.pin} ${message.level === "release" ? "released" : message.level.toUpperCase()}`, "info", message.virtualTimeNs, { category: "input" });
    }
    break;
  case "messages-missed":
    log(`The connection was lost for too long: ${message.count} messages are missing, so the board and the LCD may be wrong. Stop and run again to see the correct state.`, "error", undefined, { category: "run" });
    break;
  case "session-limit":
    log(`Session limit reached (${message.kind}).`, "error", undefined, { category: "run" });
    break;
  default:
    break;
  }
  scheduleBuzzers();
  scheduleRefresh();
}

let buzzersScheduled = false;
/** Plays the buzzers once the messages that arrived together are read. Not with the next frame: a hidden page has none. */
function scheduleBuzzers() {
  if (buzzersScheduled || !(tones.any || toneTimer)) {
    return;
  }
  buzzersScheduled = true;
  setTimeout(() => {
    buzzersScheduled = false;
    playBuzzers();
  }, 0);
}

// ---------------------------------------------------------------------------
// Examples and initialization
// ---------------------------------------------------------------------------

/** Option values of the Example menu's "Your earlier work": this, then when it was set aside. */
const EARLIER_VALUE = "earlier:";

/** The circuit an example starts from: its diagram.json, or the bare LaunchPad. */
function exampleCircuitText(example) {
  const diagram = example.diagram ? parseDiagram(example.diagram, CATALOG).diagram : null;
  return serializeDiagram(diagram ?? createDiagram({ author: "" }));
}

/**
 * The example that saved work started from. One that this simulator does not have (any more) is only { id, gone }: the
 * menu then names the work itself, and all of it is the student's.
 */
const exampleOfWork = (id) => state.examples.find((example) => example.id === id) ?? { id, gone: true };

/** What the work is compared with, to tell edits: the example's code and circuit, or nothing if it is gone. */
function baselineOf(example) {
  return example.gone
    ? { exampleId: example.id, source: null, diagramText: null }
    : { exampleId: example.id, source: projectKey(example.files), diagramText: exampleCircuitText(example) };
}

function showExample(example) {
  elements.exampleSelect.querySelector("option[data-gone]")?.remove();
  if (example.gone) {
    const option = new Option("Your own work", example.id);
    option.dataset.gone = "";
    elements.exampleSelect.prepend(option);
  }
  elements.exampleSelect.value = example.id;
  elements.exampleSummary.textContent = example.gone
    ? "Your own code and circuit. The example they started from is no longer in this simulator."
    : `${example.summary} Expected: ${example.expected}.`;
  setAboutExpanded(false);
}

/** The example's description: one line, or all of it. */
function setAboutExpanded(expanded) {
  elements.exampleAbout.dataset.expanded = String(expanded);
  elements.aboutToggle.textContent = expanded ? "Less" : "More";
  elements.aboutToggle.setAttribute("aria-expanded", String(expanded));
}

/**
 * The Example menu's first group: work set aside when another example replaced it (confirmExampleSwitch),
 * newest first. Choosing one opens it again (openEarlierWork). No group while there is none.
 */
function renderEarlierWork() {
  elements.exampleSelect.querySelector("optgroup[data-earlier]")?.remove();
  const works = drafts.earlierWork();
  if (!works.length) {
    return;
  }
  const group = document.createElement("optgroup");
  group.label = "Your earlier work (kept in this browser)";
  group.dataset.earlier = "";
  group.append(...works.map(({ savedAt, exampleId, files }) => {
    const when = new Date(savedAt).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    const title = state.examples.find((example) => example.id === exampleId)?.title ?? exampleId;
    return new Option(`${when} · ${workNames(files)}, from "${title}"`, `${EARLIER_VALUE}${savedAt}`);
  }));
  elements.exampleSelect.prepend(group);
}

/** "main.c, util.h and circuit". */
const workNames = (files) => fileNames([...files, { name: "circuit" }]);

/** Opens work that was set aside: its files, circuit and knob positions, as they were. The student presses Run. */
function openEarlierWork(work) {
  const example = exampleOfWork(work.exampleId);
  showExample(example);
  setFiles(work.files);
  showProblems([], null);
  loadDiagramText(work.diagramText, "your earlier circuit");
  state.baseline = baselineOf(example);
  saveSourceDraft();
  if (drafts.status === "saved") {
    // It is the current work again, and stored as that.
    drafts.saveEarlierWork(drafts.earlierWork().filter(({ savedAt }) => savedAt !== work.savedAt));
  }
  renderEarlierWork();
  workspaceMessage(`Your earlier ${workNames(work.files)} are back.`);
  render();
}

/** Replaces the code and circuit with the example's own (callers confirm first). */
function loadExample(id) {
  const example = state.examples.find((e) => e.id === id);
  if (!example) {
    return;
  }
  showExample(example);
  setFiles(example.files);
  showProblems([], null);
  loadDiagramText(exampleCircuitText(example), `the "${example.title}" circuit`);
  state.baseline = { exampleId: example.id, source: projectKey(example.files), diagramText: serializeDiagram(history.diagram) };
  saveSourceDraft();
  render();
}

/**
 * First example load: work restored from this browser (or typed while the
 * examples were loading) is kept, and the example it started from becomes
 * the baseline again, so edits stay recognizable as edits. Unedited code is
 * stored only as its example's name: when that example is gone, the starting
 * example's code takes its place, beside the circuit as it was.
 */
function restoreWork() {
  const draft = restored.source;
  const keepSource = restoredFiles(draft) !== null || elements.editor.value !== "";
  const keepCircuit = restored.diagram !== null;
  const from = draft?.exampleId ? exampleOfWork(draft.exampleId) : null;
  const codeGone = from?.gone && !keepSource;
  const example = from && !codeGone ? from : startingExample(state.examples);
  if (!example) {
    return;
  }
  if (!keepSource && !keepCircuit) {
    loadExample(example.id);
    return;
  }
  showExample(example);
  if (!keepSource) {
    setFiles(example.files);
  }
  if (!keepCircuit) {
    loadDiagramText(exampleCircuitText(example), `the "${example.title}" circuit`);
  }
  state.baseline = baselineOf(example);
  saveSourceDraft();
  const changes = compareWork(currentWork(), state.baseline);
  const what = [changes.source && fileNames(state.files), changes.circuit && "circuit"].filter(Boolean).join(" and ");
  if (codeGone) {
    openingMessage(`The example you had open is no longer in this simulator. This is "${example.title}"${changes.circuit ? ", with the circuit you had" : ""}.`);
  } else if (what) {
    workspaceMessage(`Restored your ${what} from this browser${example.gone ? "" : ` (example "${example.title}")`}.`);
    log(`Restored your edited ${what} from this browser's local storage (${example.gone ? "the example they started from is no longer in this simulator" : `started from example "${example.title}"`}).`, "success", undefined, { category: "workspace" });
  }
  render();
}

/**
 * A link to one example, such as `index.html?example=lab8-lcd`, opens it with its files and circuit, as picking it in
 * the menu does. The student's edits to that example stay; edits to another one are only replaced after confirm().
 */
function openLinkedExample() {
  const id = new URLSearchParams(window.location.search).get("example");
  if (!id || state.baseline?.exampleId === id) {
    return;
  }
  if (!state.examples.some((example) => example.id === id)) {
    openingMessage(`This link asks for an example named "${id}", which this simulator does not have. Choose one from the Example menu.`);
    return;
  }
  if (confirmExampleSwitch(id)) {
    elements.exampleSelect.value = id;
    loadExample(id);
    const example = state.examples.find((e) => e.id === id);
    // A lab by its name in the menu; a project or an extra experiment by the example's own.
    const lab = example.experiment ? groupByLab(state.examples).find((group) => group.examples.includes(example))?.label : null;
    const files = `${fileNames(example.files)} ${example.files.length > 1 ? "are" : "is"} open`;
    log(`Opened ${lab ?? `"${example.title}"`} from the link: ${example.diagram ? `the circuit is wired and ${files}` : files}. Press ▶ Run.`, "success", undefined, { category: "workspace" });
  }
}

/** The edited files of a source draft (see draft-store.js), or null when it has none. */
function restoredFiles(draft) {
  return draft?.files ?? (draft?.source != null ? [{ name: "main.c", text: draft.source }] : null);
}

/**
 * Asks before another example, or `opening` (earlier work), would replace edited code or circuit; true = go ahead,
 * and the edited work is set aside in the Example menu. Where the browser cannot keep it, the question says so.
 */
function confirmSwitch(title, opening = null) {
  const changes = compareWork(currentWork(), state.baseline);
  if (!changes.source && !changes.circuit) {
    return true;
  }
  const what = changes.source && changes.circuit ? `your edited ${fileNames(state.files)} and circuit` : changes.source ? `your edited ${fileNames(state.files)}` : "your circuit changes";
  const replaces = `This replaces ${what} with ${opening ? "your earlier" : "the example's"} code and circuit`;
  // Set aside first, so that the question only promises what the browser has really stored.
  const work = { savedAt: Date.now(), exampleId: state.baseline.exampleId, files: currentFiles(), diagramText: serializeDiagram(history.diagram) };
  const before = drafts.earlierWork();
  // One more while earlier work is opened: that one leaves the list as soon as it is the current work.
  const kept = drafts.saveEarlierWork(withEarlierWork(before, work, EARLIER_LIMIT + (opening ? 1 : 0)));
  const confirmed = window.confirm(kept
    ? `Load ${title}?\n\n${replaces}. Your work is kept in this browser: to get it back, choose it under "Your earlier work" in the Example menu.` +
      "\n\nChoose Cancel to keep working."
    : `Load ${title}?\n\n${replaces}, and cannot be undone: this browser could not keep a copy.` +
      `\n\nChoose Cancel to keep working${changes.circuit ? " (Save downloads your circuit as diagram.json first)" : ""}.`,
  );
  if (kept && !confirmed) {
    drafts.saveEarlierWork(before);
  }
  renderEarlierWork();
  return confirmed;
}

const confirmExampleSwitch = (id) => confirmSwitch(`example "${state.examples.find((e) => e.id === id)?.title ?? id}"`);

async function initialize() {
  renderCapabilities();
  renderLibrary();
  renderToolbar();
  renderSelectionPanel();
  updateCanvasHint();
  workspace.fit();
  render();
  try {
    const health = await api("/api/health");
    const { toolchain } = health;
    enableSerial(health.serialTerminal);
    state.i2c.supported = Boolean(health.i2c?.ports?.includes("I2C0"));
    state.distance.supported = Boolean(health.distanceSensors);
    if (state.i2c.supported || state.distance.supported) {
      renderLibrary(); // now with the parts that only this edition has
    }
    // Short enough to keep the notice on one line; the full version string is in the tooltip.
    elements.toolchainInfo.textContent = ` ${toolchain.offline}`;
    elements.toolchainInfo.title = health.isolation;
    const { examples } = await api("/api/examples");
    state.examples = examples;
    // One group per lab; the lab's own examples first.
    elements.exampleSelect.replaceChildren(
      ...groupByLab(examples).map((lab) => {
        const group = document.createElement("optgroup");
        group.label = lab.label;
        group.append(...lab.examples.map((example) => {
          const option = document.createElement("option");
          option.value = example.id;
          option.textContent = example.title;
          return option;
        }));
        return group;
      }),
    );
    renderEarlierWork();
    log("Workspace ready. Choose an example, then Run (compiles automatically).", "success");
    restoreWork(); // after it, so that the line under the circuit shows what these two say
    openLinkedExample();
  } catch (error) {
    log(`Cannot reach the local orchestrator: ${error.message}. Start it with \`npm start\`.`, "error");
    elements.compileButton.disabled = true;
    elements.runButton.disabled = true;
  }
}

// ---------------------------------------------------------------------------
// Wiring of controls
// ---------------------------------------------------------------------------

elements.watchSection.addEventListener("toggle", () => {
  renderWatchOptions();
  renderWatch();
  watchVariables();
});

elements.watchAdd.addEventListener("change", () => {
  const key = elements.watchAdd.value;
  if (key && !state.watch.keys.includes(key) && state.watch.keys.length < MAX_WATCHED) {
    state.watch.keys.push(key);
    renderWatchOptions();
    renderWatch();
    watchVariables();
  }
});

elements.registerSection.addEventListener("toggle", () => {
  renderRegisters();
  watchRegisters();
});

elements.exampleSelect.addEventListener("change", () => {
  const id = elements.exampleSelect.value;
  const earlier = drafts.earlierWork().find(({ savedAt }) => id === `${EARLIER_VALUE}${savedAt}`);
  if (earlier) {
    if (confirmSwitch("your earlier work", earlier)) {
      openEarlierWork(earlier);
      return;
    }
  } else if (confirmExampleSwitch(id)) {
    loadExample(id);
    return;
  }
  elements.exampleSelect.value = state.baseline.exampleId; // Cancel: nothing changes
});
elements.editor.addEventListener("input", () => {
  markProblemLine(null); // the marked line may have moved
  updateLineNumbers();
  updateCursorPosition();
  updateEditorStatus();
  saveSourceDraft();
});
elements.editor.addEventListener("click", updateCursorPosition);
elements.editor.addEventListener("keyup", updateCursorPosition);
elements.editor.addEventListener("scroll", () => {
  elements.lineNumbers.scrollTop = elements.editor.scrollTop;
  syncCodeColours();
  positionProblemLine();
});
new ResizeObserver(positionProblemLine).observe(elements.editor);
elements.editor.addEventListener("keydown", (event) => {
  if (event.key === "Tab") {
    event.preventDefault();
    elements.editor.setRangeText("    ", elements.editor.selectionStart, elements.editor.selectionEnd, "end");
    elements.editor.dispatchEvent(new Event("input"));
  } else if (event.key === "F8") {
    // Next problem (Shift+F8: previous), from the cursor's line, wrapping around.
    const target = nextProblem(state.problems.list, cursorLine(), event.shiftKey ? -1 : 1, state.openFile, state.files.map((file) => file.name));
    if (target) {
      event.preventDefault();
      goToProblem(target);
    }
  }
});

elements.fileTabs.addEventListener("click", (event) => {
  const tab = event.target.closest(".file-tab");
  if (tab) {
    openFile(tab.dataset.file);
  }
});
elements.fileTabs.addEventListener("keydown", (event) => {
  const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
  if (step) {
    event.preventDefault();
    event.stopPropagation(); // the arrow keys also move a selected part
    const index = state.files.findIndex((file) => file.name === state.openFile);
    openFile(state.files[(index + step + state.files.length) % state.files.length].name);
    elements.fileTabs.querySelector("[aria-selected=true]").focus();
  }
});
elements.addFileButton.addEventListener("click", addFile);
elements.removeFileButton.addEventListener("click", removeOpenFile);

elements.compileButton.addEventListener("click", () => {
  shell.finishRunHint();
  compile();
});
elements.runButton.addEventListener("click", () => {
  shell.finishRunHint();
  run();
});
elements.aboutToggle.addEventListener("click", () => setAboutExpanded(elements.exampleAbout.dataset.expanded !== "true"));

/** Library open (search box focused, all parts listed) or closed (the Add Part button and the A key). */
function setLibraryOpen(open) {
  const wasOpen = !elements.partLibrary.hidden;
  elements.partLibrary.hidden = !open;
  elements.addPartButton.setAttribute("aria-expanded", String(open));
  if (open && !wasOpen) {
    const search = elements.partLibrary.querySelector(".library-search");
    search.value = "";
    search.dispatchEvent(new Event("input"));
    search.focus();
  }
}
// A press outside the library (and its button) closes it.
document.addEventListener("pointerdown", (event) => {
  if (!elements.partLibrary.hidden && !event.target.closest?.("#partLibrary, #addPartButton")) {
    setLibraryOpen(false);
  }
}, true);

/**
 * Whether the circuit (its canvas, toolbar, or inspector) was used more recently than the code editor, the output
 * panel, the splitter, or the help.
 */
let circuitInUse = false;
const OTHER_PANES = "#editorPanel, #consolePanel, #splitter, #helpPanel";
for (const type of ["pointerdown", "focusin"]) {
  document.addEventListener(type, ({ target }) => {
    if (target.closest?.(".simulator-panel")) {
      circuitInUse = true;
    } else if (target.closest?.(OTHER_PANES)) {
      circuitInUse = false;
    }
  }, true);
}

/**
 * The circuit's keys after a toolbar action. Focus is then on the toolbar's button, or on nothing once that button is
 * disabled or the part list has closed, so the canvas does not see the key. Focus itself is never moved. Text fields,
 * the part list, and the other panes keep their keys, and Ctrl+C still copies selected text.
 */
function passKeyToCircuit(event) {
  const ctrl = event.ctrlKey || event.metaKey;
  if (!circuitInUse || event.defaultPrevented || event.altKey || isTyping(event.target)
    || event.target.closest?.(`#circuitCanvas, #partLibrary, ${OTHER_PANES}`)
    || (ctrl && event.key.toLowerCase() === "c" && !window.getSelection().isCollapsed)) {
    return;
  }
  workspace.handleKey(event);
}

// Application shortcuts. Single keys only act outside text fields; the circuit's own keys (R, Del, arrows, ...)
// are handled by the canvas when it has focus, and after a toolbar action (passKeyToCircuit).
document.addEventListener("keydown", (event) => {
  const ctrl = event.ctrlKey || event.metaKey;
  if (ctrl && !event.shiftKey && !event.altKey && event.key === "Enter") {
    event.preventDefault();
    if (!elements.runButton.disabled) {
      elements.runButton.click();
    }
  } else if (ctrl && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "b") {
    event.preventDefault();
    if (!elements.compileButton.disabled) {
      elements.compileButton.click();
    }
  } else if (event.key === "Escape" && (shell.helpOpen || !elements.partLibrary.hidden)) {
    if (!elements.partLibrary.hidden) {
      setLibraryOpen(false);
      elements.addPartButton.focus();
    }
    shell.setHelp(false);
  } else if (!ctrl && !event.altKey && !isTyping(event.target) && event.key === "?") {
    event.preventDefault();
    shell.setHelp(!shell.helpOpen);
  } else if (!ctrl && !event.altKey && !isTyping(event.target) && (event.key === "a" || event.key === "A")) {
    event.preventDefault();
    setLibraryOpen(true);
  } else {
    passKeyToCircuit(event);
  }
});
elements.pauseButton.addEventListener("click", () => control("pause"));
elements.resetButton.addEventListener("click", () => control("reset"));
elements.stopButton.addEventListener("click", stop);

elements.zoomInButton.addEventListener("click", () => workspace.zoom(1.25));
elements.zoomOutButton.addEventListener("click", () => workspace.zoom(0.8));
elements.fitButton.addEventListener("click", () => workspace.fit());
elements.gridToggle.addEventListener("click", () => { workspace.showGrid = !workspace.showGrid; });
elements.snapToggle.addEventListener("click", () => { workspace.snapToGrid = !workspace.snapToGrid; });
elements.undoButton.addEventListener("click", () => workspace.undo());
elements.redoButton.addEventListener("click", () => workspace.redo());
elements.rotateButton.addEventListener("click", () => workspace.rotateSelection());
elements.duplicateButton.addEventListener("click", () => workspace.duplicateSelection());
elements.deleteButton.addEventListener("click", () => workspace.deleteSelection());
elements.addPartButton.addEventListener("click", () => setLibraryOpen(elements.partLibrary.hidden));
elements.saveDiagramButton.addEventListener("click", () => {
  const blob = new Blob([serializeDiagram(history.diagram)], { type: "application/json" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = "diagram.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1_000);
  workspaceMessage("Saved diagram.json.");
});
// A real button (Tab, Enter, Space) opens the hidden file input's chooser.
elements.loadDiagramButton.addEventListener("click", () => elements.loadDiagramInput.click());
elements.loadDiagramInput.addEventListener("change", async () => {
  const file = elements.loadDiagramInput.files?.[0];
  if (file) {
    importDiagramFile(await file.text(), file.name);
  }
  elements.loadDiagramInput.value = "";
});

elements.consoleTabs.forEach((tab) => tab.addEventListener("click", () => {
  ownTab = tab.dataset.console;
  selectConsoleTab(tab.dataset.console);
}));
elements.consoleToggle.addEventListener("click", () => {
  ownTab = shell.consoleOpen ? consoleTab : "none"; // after layout.js has folded or opened it
});
elements.analyzerPause.addEventListener("click", () => (logicView.paused ? logicView.resume() : logicView.pause()));
elements.analyzerZoomOut.addEventListener("click", () => logicView.zoom(1));
elements.analyzerZoomIn.addEventListener("click", () => logicView.zoom(-1));
elements.analyzerFit.addEventListener("click", () => logicView.fit());
new ResizeObserver(() => consoleTab === "analyzer" && logicView.draw({ now: true })).observe(elements.analyzerPanel);
// Typing goes through a hidden text field, as in other web terminals, so that keyboards, input methods and on-screen
// keyboards all work: Enter, Backspace and the arrows are sent from their key, text from what the field receives.
elements.serialScreen.addEventListener("mouseup", () => {
  if (window.getSelection().isCollapsed) {
    elements.serialInput.focus({ preventScroll: true }); // a click types here; a drag selects text to copy
  }
});
for (const [type, focused] of [["focus", true], ["blur", false]]) {
  elements.serialInput.addEventListener(type, () => elements.serialScreen.classList.toggle("is-focused", focused));
}
elements.serialInput.addEventListener("keydown", (event) => {
  const bytes = event.isComposing ? null : keyBytes(event);
  if (bytes) {
    event.preventDefault();
    typeToBoard(bytes);
  }
});
const sendTyped = () => {
  const text = elements.serialInput.value;
  elements.serialInput.value = "";
  if (text) {
    typeToBoard(textBytes(text));
  }
};
elements.serialInput.addEventListener("input", (event) => {
  if (!event.isComposing) {
    sendTyped();
  }
});
elements.serialInput.addEventListener("compositionend", sendTyped);
elements.serialBaud.addEventListener("change", () => {
  state.serial.baud = Number(elements.serialBaud.value);
  saveSerialPrefs();
  renderSerialStatus();
  if (state.session.id && simulationLive()) {
    sendSerial({ baud: state.serial.baud });
  }
});
elements.serialEcho.addEventListener("change", () => {
  state.serial.echo = elements.serialEcho.checked;
  saveSerialPrefs();
});
elements.consoleCategory.append(
  new Option("All sources", "all"),
  ...Object.entries(CATEGORIES).map(([value, label]) => new Option(label, value)),
);
elements.consoleTools.addEventListener("click", (event) => {
  const chip = event.target.closest(".console-chip");
  if (chip?.dataset.view) {
    setConsoleFilter({ view: chip.dataset.view });
  } else if (chip?.dataset.level) {
    // "Info" covers information and success messages; errors are not a choice (always shown).
    const levels = new Set(consoleView.filter.levels);
    const group = chip.dataset.level === "info" ? ["info", "success"] : [chip.dataset.level];
    const on = !levels.has(chip.dataset.level);
    group.forEach((level) => (on ? levels.add(level) : levels.delete(level)));
    setConsoleFilter({ levels });
  }
});
elements.consoleCategory.addEventListener("change", () => setConsoleFilter({ category: elements.consoleCategory.value }));
elements.consoleFilter.addEventListener("input", () => setConsoleFilter({ text: elements.consoleFilter.value.trim() }));
elements.clearConsoleButton.addEventListener("click", () => {
  if (consoleTab === "serial") {
    state.serial.screen.clear();
    renderSerialScreen();
    return;
  }
  if (consoleTab === "analyzer") {
    capture.clear();
    logicView.restart();
    logicView.draw({ now: true });
    return;
  }
  consoleLog.clear();
  elements.consoleOutput.replaceChildren();
  renderConsole();
  elements.eventsOutput.replaceChildren();
  state.eventCount = 0;
  elements.eventCount.textContent = "0";
});
window.addEventListener("beforeunload", closeStream);

// Expose read-only hooks for automated browser tests.
window.__tm4c = Object.freeze({
  workspace,
  get signals() {
    const { now, channels } = capture.view();
    return { now, channels: channels.map(({ id, pins, trace }) => ({ id, pins, times: [...trace.times], levels: [...trace.levels] })) };
  },
  get diagram() {
    return history.diagram;
  },
  serialize: () => serializeDiagram(history.diagram),
  load: (text) => loadDiagramText(text, "test input"),
});

// Restore the student's source before anything else runs, so the asynchronous
// example load can tell it apart from an empty editor and keep it.
setFiles(restoredFiles(restored.source) ?? state.files);
if (restored.unreadable.length) {
  log(`A saved ${restored.unreadable.join(" and ")} draft could not be read; it was set aside and the example is shown instead.`, "warning", undefined, { category: "workspace" });
}
renderDraftStatus();
initialize();
