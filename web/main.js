(() => {
  "use strict";

  // Double-clicking index.html makes the page a file:// document. Chromium then
  // rejects every call to the rules API with "Failed to fetch", so bounce to
  // the HTTP entry point served by the engine (or by the static server).
  if (window.location.protocol === "file:") {
    const target = "http://127.0.0.1:8766/web/index.html";
    let settled = false;
    const showNotice = (heading, lines) => {
      const wrapper = document.createElement("div");
      wrapper.style.cssText = "font-family:system-ui,'Segoe UI',sans-serif;background:#10151c;"
        + "color:#dbe4ef;min-height:100vh;display:flex;align-items:center;justify-content:center;"
        + "margin:0;padding:24px;box-sizing:border-box;line-height:1.8";
      const card = document.createElement("div");
      card.style.maxWidth = "720px";
      const title = document.createElement("h2");
      title.style.margin = "0 0 12px";
      title.textContent = heading;
      card.appendChild(title);
      for (const line of lines) {
        if (line instanceof Node) {
          card.appendChild(line);
          continue;
        }
        const paragraph = document.createElement("p");
        paragraph.style.margin = "0 0 8px";
        paragraph.textContent = line;
        card.appendChild(paragraph);
      }
      wrapper.appendChild(card);
      document.body.replaceChildren(wrapper);
    };
    const link = document.createElement("a");
    link.href = target;
    link.textContent = target;
    link.style.color = "#6cb6ff";

    const connecting = document.createElement("p");
    connecting.style.margin = "0 0 8px";
    connecting.append("页面被直接从磁盘打开了，浏览器会拦截规则引擎请求。正在尝试转到 ", link, "。");
    showNotice("正在连接 autoOCS…", [connecting]);

    // A cross-origin image is not subject to CORS, so it tells us whether the
    // engine is up before we navigate away to a page that may not exist.
    const probe = new Image();
    probe.onload = () => {
      if (settled) return;
      settled = true;
      window.location.replace(target);
    };
    probe.onerror = () => {
      if (settled) return;
      settled = true;
      showNotice("未检测到规则引擎", [
        "请双击项目根目录的“启动游戏.bat”，它会启动引擎并打开游戏页面。",
        `也可以手动启动后访问 ${target}。`,
      ]);
    };
    probe.src = `http://127.0.0.1:8766/web/assets/markers/reserve-soviet.png?probe=${Date.now()}`;
    return;
  }

  const MAP = {
    width: 11815,
    height: 7590,
    image: "OCS_The_Third_Winter_1_15/images/4-Map-Composite-Final.png",
    orientation: "flat-top",
    stagger: "odd",
    sheets: null,
    images: null,
    grid: {
      dx: 94.9,
      dy: 109.6,
      originX: 73,
      originY: 75,
      sheets: null,
      minCol: 62,
      maxCol: 123,
      minRow: 33,
      maxRow: 68,
      bounds: { x1: 5916, y1: 3745, x2: 11804, y2: 7580 },
    },
    // VSAV stores piece anchor coordinates, not visual hex-center coordinates.
    vsavToMap: { x: 4.5, y: 44.4 },
  };

  const viewport = document.getElementById("viewport");
  const world = document.getElementById("world");
  const gridSvg = document.getElementById("gridSvg");
  const dumpsLayer = document.getElementById("dumpsLayer");
  const airbasesLayer = document.getElementById("airbasesLayer");
  const airHqsLayer = document.getElementById("airHqsLayer");
  const unitsLayer = document.getElementById("unitsLayer");
  const mapImage = document.getElementById("mapImage");
  const stackList = document.getElementById("stackList");
  const logBox = document.getElementById("log");
  const ENGINE_API = window.location.port === "8766"
    ? "/api/main"
    : "http://127.0.0.1:8766/api/main";
  const AUTOSTART = new URLSearchParams(window.location.search).get("autostart") === "1";
  const SAVES_STORAGE_KEY = "autoocs.saves.v1";
  const SETTINGS_STORAGE_KEY = "autoocs.settings.v1";
  const LAST_SESSION_STORAGE_KEY = "autoocs.lastSession.v1";
  const MAX_SAVES = 24;

  function isStepLossMarker(unit) {
    return /^step\s*loss/i.test(unit.name || "")
      || /steploss/i.test(unit.image || "");
  }

  function isSupplyMarker(unit) {
    const name = unit.name || "";
    const image = unit.image || "";
    return /misc_SP-/i.test(image)
      || /^(?:Allied|Axis|Soviet) Supply$/i.test(name)
      || /Railhead/i.test(name);
  }

  function faceImageForMode(unit, engineUnit) {
    const image = engineUnit?.image || unit.image || "";
    if (!image) return "";
    if (engineUnit?.type === "aircraft" && engineUnit.stepLosses > 0 && /\.png$/i.test(image)) {
      return image.replace(/\.png$/i, "B.png");
    }
    const face = engineUnit?.mode === "reserve"
      ? (engineUnit.reserveFace || "combat")
      : engineUnit?.mode;
    if (face !== "movement") return image;
    if (engineUnit?.backImage) return engineUnit.backImage;
    if (engineUnit?.movementImage) return engineUnit.movementImage;
    const suffix = state.assets?.backFaceSuffix || "B";
    if (new RegExp(`${suffix}\\.png$`, "i").test(image)) return image;
    return image.replace(/\.png$/i, `${suffix}.png`);
  }

  function unitImageSrc(image) {
    if (!image) return "";
    if (/^(?:https?:|data:|\.{1,2}\/|\/)/i.test(image)) return encodeURI(image);
    const override = state.assets?.unitImages?.[image];
    if (override) {
      if (/^(?:https?:|data:|\.{1,2}\/|\/)/i.test(override)) return encodeURI(override);
      return encodeURI(`${state.assets?.unitImageRoot || ""}${override}`);
    }
    return encodeURI(`${state.assets?.unitImageRoot || ""}${image}`);
  }

  function markerImageSrc(kind, side) {
    const template = state.assets?.markers?.[kind];
    const id = sideId(side);
    if (typeof template === "object" && template) {
      return String(template[id] ?? template[Object.keys(template)[0]] ?? "");
    }
    if (typeof template !== "string" || !template) return "";
    return template.replaceAll("{side}", id);
  }

  function supplyFaceSrc(dump) {
    const t = Math.max(0, Number(dump.t) || 0);
    const face = state.assets?.supplyFace;
    if (face?.pattern) {
      const n = t > 0 && t < 4 ? Math.ceil(t) : Math.max(1, Math.min(5, Math.floor(t / 4) || 1));
      const file = face.pattern
        .replaceAll("{n}", String(n))
        .replaceAll("{t}", String(t));
      return unitImageSrc(`${face.root || ""}${file}`);
    }
    return unitImageSrc(dumpFaceImage(dump));
  }

  const missingBackFaces = new Set();

  function applyUnitFace(imageElement, unit, engineUnit) {
    if (!imageElement) return;
    let face = faceImageForMode(unit, engineUnit);
    if (face !== unit.image && missingBackFaces.has(face)) face = unit.image;
    if (!face || imageElement.dataset.face === face) return;
    imageElement.dataset.face = face;
    imageElement.onload = () => {
      imageElement.style.display = "";
      imageElement.parentElement?.classList.remove("no-image");
    };
    imageElement.onerror = () => {
      const current = imageElement.dataset.face;
      if (!current) return;
      if (current !== unit.image && !missingBackFaces.has(current)) {
        missingBackFaces.add(current);
        imageElement.dataset.face = unit.image;
        imageElement.src = unitImageSrc(unit.image);
        return;
      }
      // The repository ships no official artwork; show a side-coloured marker
      // instead of a broken image when the user has not imported the module.
      imageElement.style.display = "none";
      imageElement.parentElement?.classList.add("no-image");
    };
    imageElement.src = unitImageSrc(face);
  }

  let rawUnitsFile = "kirovograd-units.json";
  let rawMapUnits = window.AUTOOCS_UNITS.filter(u => u.locationKind === "map");
  let stepLossMarkers = rawMapUnits.filter(isStepLossMarker);
  let supplyMarkers = rawMapUnits.filter(unit => !isStepLossMarker(unit) && isSupplyMarker(unit));
  let gameplayDomIds = new Set(rawMapUnits
    .filter(unit => !isStepLossMarker(unit) && !isSupplyMarker(unit))
    .map(unit => String(unit.id)));
  let rawMapUnitPositions = new Map(rawMapUnits.map(unit => [
    String(unit.id),
    { x: unit.x, y: unit.y },
  ]));

  function applyRawUnits(units) {
    window.AUTOOCS_UNITS = units;
    rawMapUnits = units.filter(unit => unit.locationKind === "map");
    stepLossMarkers = rawMapUnits.filter(isStepLossMarker);
    supplyMarkers = rawMapUnits.filter(unit => !isStepLossMarker(unit) && isSupplyMarker(unit));
    gameplayDomIds = new Set(rawMapUnits
      .filter(unit => !isStepLossMarker(unit) && !isSupplyMarker(unit))
      .map(unit => String(unit.id)));
    rawMapUnitPositions = new Map(rawMapUnits.map(unit => [
      String(unit.id),
      { x: unit.x, y: unit.y },
    ]));
    state.units = rawMapUnits.filter(unit => !isStepLossMarker(unit) && !isSupplyMarker(unit));
  }

  async function ensureRawUnitsForScenario(scenario) {
    const file = scenario?.webUnits || "kirovograd-units.json";
    if (file === rawUnitsFile) return;
    const response = await fetch(`./data/${file}`, { cache: "no-cache" });
    if (!response.ok) throw new Error(`算图数据加载失败：${file} (HTTP ${response.status})`);
    const payload = await response.json();
    if (!Array.isArray(payload)) throw new Error(`算图数据格式无效：${file}`);
    applyRawUnits(payload);
    rawUnitsFile = file;
    log(`已加载算图数据：${file}（${payload.length} 个对象）。`);
  }
  const initialSettings = readSettings();
  let scenariosCache = null;
  let selectedScenarioId = null;
  let startBusy = false;
  let saveBusy = false;

  function createCombatChoiceState() {
    return {
      combatId: null,
      attackerOption: null,
      defenderOption: null,
      attackerRetreatTo: null,
      defenderRetreatTo: null,
      unitRetreats: { attacker: {}, defender: {} },
      mixedPreview: { attacker: null, defender: null },
      mixedLossCount: { attacker: 0, defender: 0 },
      mixedLossUnitIds: { attacker: [], defender: [] },
      mixedLoading: { attacker: false, defender: false },
      retreatPick: null,
      advance: true,
      advanceUnitIds: [],
    };
  }

  const state = {
    units: rawMapUnits.filter(unit => !isStepLossMarker(unit) && !isSupplyMarker(unit)),
    sideLabels: {},
    sideColors: {},
    sides: [],
    assets: {
      unitImageRoot: "../OCS_The_Third_Winter_1_15/images/",
      backFaceSuffix: "B",
      stepLoss: {
        root: "../OCS_The_Third_Winter_1_15/images/",
        pattern: "steploss {level} {suffix}.png",
        bySide: { soviet: "A", axis: "X" },
      },
      markers: {
        dg: "./assets/markers/dg-{side}.png",
        reserve: "./assets/markers/reserve-{side}.png",
      },
      supplyFace: {
        root: "../OCS_The_Third_Winter_1_15/images/",
        pattern: "misc_SP-{n}.png",
      },
    },
    selected: null,
    selectedKey: "",
    selection: { hexKey: null, hexId: null, unitIds: [], picked: new Set(), cycle: -1 },
    attackSet: new Set(),
    reach: { entries: [], byId: new Map(), overrunTargets: new Set(), unitIds: [] },
    moveMode: true,
    gridVisible: initialSettings.showGrid,
    zocSide: null,
    zocRequest: 0,
    supplySide: null,
    supplyRequest: 0,
    supplyRangeSide: null,
    supplyRangeRequest: 0,
    spRequest: 0,
    fuelByUnit: new Map(),
    fuelHqById: new Map(),
    fuelRequest: 0,
    dumps: [],
    dumpsVisible: true,
    dumpAlloc: null,
    scale: 0.22,
    x: 0,
    y: 0,
    dragStart: null,
    dragging: false,
    suppressClick: false,
    lastPick: null,
    lastReinforcementPendingId: null,
    engine: {
      connected: false,
      phase: null,
      side: null,
      turnSide: null,
      turn: null,
      weather: "dry",
      flightWeather: "normal",
      scenario: null,
      moveInProgress: false,
      unitsById: new Map(),
      pendingCombat: null,
      pendingTransportDisplacements: [],
      pendingReinforcements: [],
      barrages: [],
      airbases: [],
      railGauge: null,
      portControl: {},
      portDamage: {},
      phaseStartHexes: {},
      dumpDestructionAttempts: [],
      titleRules: null,
    },
    legalRequest: 0,
    combats: [],
    attackPrep: null,
    combatSupplyQuote: null,
    combatSupplyRequest: 0,
    combatSupplyAllocations: { attacker: new Map(), defender: new Map() },
    combatChoice: createCombatChoiceState(),
    retreatPickSide: null,
    autoRetreat: false,
    barrageMode: false,
    barragePrep: null,
    barrageRequest: 0,
    airbaseDowngradeMode: false,
    fortMode: null,
    fortLevels: {},
    air: {
      mode: null,
      buildMode: false,
      bases: [],
      patrolZones: {},
      showPatrolZones: false,
      cargoSp: 0,
      cargoUnitIds: new Set(),
      request: 0,
      missions: [],
      trainbusting: [],
      airHqs: [],
      airdropPlans: [],
      planMode: false,
      hqDropId: null,
      hqMoveId: null,
    },
    combatBusy: false,
    actionBusy: false,
    settings: initialSettings,
    session: {
      active: false,
      mode: null,
      scenarioId: null,
      scenarioTitle: null,
      setupUnitIds: [],
    },
  };

  const unitElements = new Map();

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function applyTransform() {
    state.x = clamp(state.x, viewport.clientWidth - MAP.width * state.scale, Math.min(0, viewport.clientWidth / 4));
    state.y = clamp(state.y, viewport.clientHeight - MAP.height * state.scale, Math.min(0, viewport.clientHeight / 4));
    world.style.transform = `translate(${state.x}px, ${state.y}px) scale(${state.scale})`;
  }

  function sideClass(unit) {
    return `side-${sideId(unit?.side) || "unknown"}`;
  }

  /** Raw VSAV counter sides are display names; engine sides are scenario ids. */
  function sideId(value) {
    if (!value) return "";
    const text = String(value).trim();
    const direct = state.sides.find(side => side.toLowerCase() === text.toLowerCase());
    if (direct) return direct;
    const labelled = Object.entries(state.sideLabels || {})
      .find(([side, label]) => side.toLowerCase() === text.toLowerCase()
        || String(label).toLowerCase() === text.toLowerCase());
    if (labelled) return labelled[0];
    return text.toLowerCase();
  }

  function sideDisplayName(value) {
    const id = sideId(value);
    if (!id) return "—";
    return state.sideLabels?.[id] ?? value ?? id;
  }

  function sideColor(value) {
    const id = sideId(value);
    return state.sideColors?.[id] ?? "";
  }

  function isSide(value, expected) {
    return sideId(value) === sideId(expected);
  }

  function cycleSideSelection(current) {
    const sides = state.sides.length ? state.sides : ["soviet", "axis"];
    if (!current) return sides[0] ?? null;
    const index = sides.indexOf(sideId(current));
    if (index < 0 || index + 1 >= sides.length) return null;
    return sides[index + 1];
  }

  function paintSideButton(button, side, prefix) {
    if (!button) return;
    const sides = state.sides.length ? state.sides : ["soviet", "axis"];
    for (const candidate of sides) button.classList.remove(`${prefix}-${candidate}`);
    button.classList.toggle("active", Boolean(side));
    if (side) button.classList.add(`${prefix}-${sideId(side)}`);
  }

  function clearSideClasses(root, selector, prefix) {
    root.querySelectorAll(selector).forEach(element => {
      for (const name of [...element.classList]) {
        if (name.startsWith(`${prefix}-`)) element.classList.remove(name);
      }
    });
  }

  function createUnitElement(unit) {
    const element = document.createElement("div");
    element.className = `unit ${sideClass(unit)}`;
    element.style.left = `${unit.x}px`;
    element.style.top = `${unit.y}px`;
    element.title = unit.name || unit.factory;
    element.dataset.id = unit.id;
    element.style.zIndex = String(unit.zorder || 0);

    if (unit.image) {
      const image = document.createElement("img");
      image.alt = unit.name || "unit";
      image.loading = "lazy";
      image.draggable = false;
      element.appendChild(image);
      applyUnitFace(image, unit, null);
    } else {
      element.classList.add("no-image");
    }

    const stepLossBadge = document.createElement("div");
    stepLossBadge.className = "step-loss-badge hidden";
    element.appendChild(stepLossBadge);

    const dgBadge = document.createElement("div");
    dgBadge.className = "dg-badge hidden";
    element.appendChild(dgBadge);

    const reserveBadge = document.createElement("div");
    reserveBadge.className = "reserve-badge hidden";
    element.appendChild(reserveBadge);

    return element;
  }

  function dumpFaceImage(dump) {
    const t = Math.max(0, Number(dump.t) || 0);
    // VSAV has separate 1T/2T/3T token faces. Do not show a full 1 SP
    // counter when a dump has already been partly consumed.
    if (t > 0 && t < 4) return `misc_SP-${Math.ceil(t)}T.png`;
    const printed = Math.max(1, Math.min(5, Math.floor(t / 4) || 1));
    return `misc_SP-${printed}.png`;
  }

  function combatAllocationForDump(dump) {
    const prep = state.attackPrep;
    const quote = state.combatSupplyQuote;
    if (!prep || !quote || quote.error) return null;
    const attacker = state.engine.unitsById.get(String(prep.attackerUnitIds[0]));
    if (!attacker) return null;
    const role = dump.side === attacker.side ? "attacker" : "defender";
    const info = quote[role];
    if (!info?.quote?.enabled || !info.quote.available || info.costT <= 0) return null;
    const option = (info.quote.options || [])
      .find(candidate => String(candidate.dumpId) === String(dump.id));
    if (!option) return null;
    return { role, info, option };
  }

  function combatAllocationAmount(role, dumpId) {
    return Number(state.combatSupplyAllocations[role]?.get(String(dumpId)) || 0);
  }

  function setCombatAllocation(role, dumpId, amount, max) {
    const value = Math.max(0, Math.min(Number(max) || 0, Math.trunc(Number(amount) || 0)));
    const allocation = state.combatSupplyAllocations[role];
    if (!allocation) return 0;
    if (value > 0) allocation.set(String(dumpId), value);
    else allocation.delete(String(dumpId));
    return value;
  }

  function renderDumps(dumps = []) {
    state.dumps = dumps || [];
    if (!dumpsLayer) return;
    dumpsLayer.replaceChildren();
    dumpsLayer.style.display = state.dumpsVisible ? "" : "none";
    for (const dump of state.dumps) {
      const t = Math.max(0, Number(dump.t) || 0);
      const globalHex = dHexToGlobal(dump.hex);
      if (!globalHex) continue;
      const center = hexCenter(globalHex.col, globalHex.row);
      const allocation = combatAllocationForDump(dump);
      const allocated = allocation ? combatAllocationAmount(allocation.role, dump.id) : 0;
      const element = document.createElement("div");
      element.className = `dump side-${sideId(dump.side)}`;
      if (allocation) element.classList.add("allocatable");
      if (allocated > 0) element.classList.add("alloc-selected");
      element.dataset.dumpId = String(dump.id);
      element.dataset.hex = dump.hex;
      element.style.left = `${center.x}px`;
      element.style.top = `${center.y}px`;
      const image = document.createElement("img");
      image.src = supplyFaceSrc(dump);
      image.alt = dump.name || "SP";
      image.draggable = false;
      element.appendChild(image);
      const label = document.createElement("span");
      label.className = "dump-t";
      label.textContent = t > 0 && t % 4 === 0 ? `${t / 4} SP` : `${t}T`;
      element.appendChild(label);
      if (allocated > 0) {
        const allocLabel = document.createElement("span");
        allocLabel.className = "dump-alloc";
        allocLabel.textContent = `-${allocated}T`;
        element.appendChild(allocLabel);
      }
      const sp = Number.isFinite(dump.sp) ? dump.sp : t / 4;
      element.title = `${dump.name || "补给堆"} · ${dump.hex} · ${sp} SP / ${t}T`
        + (allocation
          ? `\n点击分配战斗补给（${allocation.role === "attacker" ? "攻方" : "守方"}，已分配 ${allocated}T）`
          : "");
      if (allocation) {
        element.addEventListener("pointerdown", event => event.stopPropagation());
        element.addEventListener("pointerup", event => event.stopPropagation());
        element.addEventListener("click", event => {
          event.stopPropagation();
          openDumpAllocationPopover(dump, allocation.role, event.clientX, event.clientY);
        });
      }
      dumpsLayer.appendChild(element);
    }
    refreshDumpAllocationPopover();
  }

  const STACK_VISUAL_STEP = 7;
  const STACK_FOCUS_Z = 900000;

  function applyStackVisuals() {
    const groups = new Map();
    for (const unit of state.units) {
      const element = unitElements.get(unit);
      if (!element) continue;
      const hex = pointToHex(unit.x, unit.y);
      if (Math.hypot(unit.x - hex.center.x, unit.y - hex.center.y) > 4) {
        element.style.transform = "";
        element.style.zIndex = String(unit.zorder || 0);
        continue;
      }
      const key = hexKey(hex);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(unit);
    }

    const focusId = state.selected ? String(state.selected.id) : null;
    for (const group of groups.values()) {
      group.sort((left, right) => (right.zorder || 0) - (left.zorder || 0));
      if (group.length === 1) {
        const element = unitElements.get(group[0]);
        element.style.transform = "";
        element.style.zIndex = String(group[0].zorder || 0);
        continue;
      }
      group.forEach((unit, index) => {
        const element = unitElements.get(unit);
        const offset = (index - (group.length - 1) / 2) * STACK_VISUAL_STEP;
        element.style.transform = `translate(calc(-50% + ${offset}px), calc(-50% + ${offset}px))`;
        element.style.zIndex = String(String(unit.id) === focusId ? STACK_FOCUS_Z : (unit.zorder || 0));
      });
    }
  }

  function log(message) {
    const row = document.createElement("div");
    const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    row.textContent = `[${time}] ${message}`;
    logBox.prepend(row);
    if (logBox.children.length > 100) logBox.removeChild(logBox.lastElementChild);
  }

  function sheetDefinition(sheet) {
    const key = String(sheet || "").toUpperCase();
    return MAP.grid.sheets?.[key] || null;
  }

  /** Global (col,row) -> sheet hex id, using engine grid calibration. */
  function globalToHexId(hex) {
    const sheets = MAP.grid.sheets ? Object.values(MAP.grid.sheets) : [];
    for (const sheet of sheets) {
      const columnDelta = hex.col - sheet.columnOffset;
      const rowValue = sheet.rowInvert === false
        ? hex.row - sheet.rowOffset
        : sheet.rowOffset - hex.row;
      if (columnDelta < sheet.minColumn || columnDelta > sheet.maxColumn) continue;
      if (rowValue < sheet.minRow || rowValue > sheet.maxRow) continue;
      return `${sheet.sheet}${columnDelta}.${rowValue}`;
    }
    // Legacy TTW D-sheet fallback for saves without calibration.
    return `D${hex.col - 61}.${69 - hex.row}`;
  }

  function dHexToGlobal(id) {
    const match = /^([A-Za-z]+)(\d+)\.(\d+)$/.exec(String(id || ""));
    if (!match) return null;
    const sheet = sheetDefinition(match[1]);
    const sheetCol = Number(match[2]);
    const sheetRow = Number(match[3]);
    if (sheet) {
      return {
        col: sheet.columnOffset + sheetCol,
        row: sheet.rowInvert === false
          ? sheet.rowOffset + sheetRow
          : sheet.rowOffset - sheetRow,
      };
    }
    if (match[1].toUpperCase() !== "D") return null;
    return { col: sheetCol + 61, row: 69 - sheetRow };
  }

  function sideLabel(side) {
    return sideDisplayName(side);
  }

  function phaseLabel(phase) {
    return phase || "—";
  }

  function weatherLabel(weather) {
    return ({
      dry: "干燥",
      mud: "泥泞",
      freeze: "冰冻",
      thaw: "解冻",
    })[weather] || weather || "—";
  }

  function flightWeatherLabel(weather) {
    return ({
      normal: "正常",
      limited: "受限",
      noFlight: "禁飞",
    })[weather] || weather || "—";
  }

  function updateEngineStatus(message) {
    const statusElement = document.getElementById("engineStatus");
    const sideElement = document.getElementById("engineSide");
    const turnSideElement = document.getElementById("engineTurnSide");
    const phaseElement = document.getElementById("enginePhase");
    const turnElement = document.getElementById("engineTurn");
    const phaseHint = document.getElementById("phaseHint");
    const endPhaseButton = document.getElementById("endPhase");
    if (!statusElement) return;
    const oos = [...state.engine.unitsById.values()].filter(unit => !unit.supplied).length;
    if (message) statusElement.textContent = message;
    else statusElement.textContent = state.engine.connected
      ? `已连接 · 地面 ${weatherLabel(state.engine.weather)} · 飞行 ${flightWeatherLabel(state.engine.flightWeather)}${oos ? ` · ${oos} 个断补` : ""}`
      : "未连接";
    statusElement.classList.toggle("ok", state.engine.connected);
    statusElement.classList.toggle("bad", !state.engine.connected);
    sideElement.textContent = sideLabel(state.engine.side);
    if (turnSideElement) turnSideElement.textContent = sideLabel(state.engine.turnSide);
    phaseElement.textContent = phaseLabel(state.engine.phase);
    turnElement.textContent = state.engine.turn == null ? "—" : String(state.engine.turn);
    if (phaseHint) phaseHint.textContent = phaseHintText(state.engine.phase);
    if (endPhaseButton) {
      endPhaseButton.disabled = !state.engine.connected
        || Boolean(state.engine.pendingCombat)
        || Boolean(state.engine.pendingTransportDisplacements?.length)
        || Boolean(state.engine.pendingReinforcements?.length);
    }
    if (state.selected) {
      updateFortControls(state.engine.unitsById.get(String(state.selected.id)));
    }
  }

  function phaseHintText(phase) {
    if (phase === "reaction") return "反应阶段：非回合方行动，只能释放预备单位（1/2 MA）并突袭，不能进行常规地面战斗。";
    if (phase === "movement") return "移动阶段：可切换战斗/运动/预备模式；预备单位只能走 1/4 MA，且不能攻击。空军只能执行低空扫射、扫荡、空运/空投和基地转移；空中射击已移到战斗阶段射击环节。";
    if (phase === "combat") return "战斗阶段：Shift+左键选择多格进攻单位，右键敌方堆叠即时结算；炮兵可点“炮兵射击”后右键目标格；空中射击也在本阶段执行。";
    if (phase === "exploit") return "进击阶段：只有进击模式单位（1/2 MA）和已释放预备单位（全额 MA）可以移动/战斗；进击炮兵与空军任务也可执行。";
    if (phase === "supply") return "补给阶段：可消耗 SP 替代缺失的补给线；空军基地可花费 1T 整备飞机。";
    if (phase === "reinforcement") return "增援阶段：地图高亮为抵达格；点击高亮格放置待抵达增援。";
    return "清理阶段：移除本回合进击标志并准备下一方回合。";
  }

  function engineNetworkError(error) {
    if (error?.name === "AbortError") {
      return new Error("规则引擎响应超时。请稍后重试；若仍失败，请重新运行“启动游戏.bat”。");
    }
    return new Error(
      "无法连接规则引擎（127.0.0.1:8766）。请双击项目根目录的“启动游戏.bat”，"
      + "或从 http://127.0.0.1:8766/web/index.html 打开游戏；直接双击 index.html 会被浏览器拦截。",
    );
  }

  /**
   * Retries are opt-in: only idempotent calls (GET, /new) may pass a retry
   * count, because replaying a POST /action would apply a game action twice.
   */
  async function fetchEngineJson(path, options = {}) {
    const { retries = 0, retryDelay = 700, timeout = 60000, ...init } = options;
    let response = null;
    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), timeout);
      try {
        response = await fetch(ENGINE_API + path, { ...init, signal: controller.signal });
        break;
      } catch (error) {
        lastError = engineNetworkError(error);
        if (attempt < retries) {
          await new Promise(resolve => window.setTimeout(resolve, retryDelay));
        }
      } finally {
        window.clearTimeout(timer);
      }
    }
    if (!response) throw lastError ?? engineNetworkError(null);
    let payload = {};
    try {
      payload = await response.json();
    } catch {
      payload = {};
    }
    if (!response.ok) {
      throw new Error(payload.message || payload.error || `HTTP ${response.status}`);
    }
    return payload;
  }

  function resolveMapImage(src) {
    if (!src) return "";
    if (/^(?:https?:|data:|\.{1,2}\/|\/)/i.test(src)) return src;
    return `../${src}`;
  }

  /**
   * Apply engine map metadata. This is what makes the web client reusable for
   * other scenarios/titles: sheet offsets, art, orientation and grid bounds all
   * come from the scenario bundle instead of the old hard-coded D-sheet.
   */
  function applyMapDefinition(map) {
    if (!map?.grid) return;
    const grid = map.grid;
    MAP.width = Number(map.width) || MAP.width;
    MAP.height = Number(map.height) || MAP.height;
    MAP.image = map.image || MAP.image;
    MAP.orientation = map.orientation || "flat-top";
    MAP.stagger = map.stagger || "odd";
    MAP.images = Array.isArray(map.images) ? map.images : null;
    MAP.grid = {
      ...MAP.grid,
      dx: Number(grid.dx) || MAP.grid.dx,
      dy: Number(grid.dy) || MAP.grid.dy,
      originX: Number(grid.originX) || MAP.grid.originX,
      originY: Number(grid.originY) || MAP.grid.originY,
      bounds: grid.bounds || MAP.grid.bounds,
      minCol: Number(grid.minColumn ?? MAP.grid.minCol),
      maxCol: Number(grid.maxColumn ?? MAP.grid.maxCol),
      minRow: Number(grid.minRow ?? MAP.grid.minRow),
      maxRow: Number(grid.maxRow ?? MAP.grid.maxRow),
      sheets: grid.sheets || null,
    };
    world.style.width = `${MAP.width}px`;
    world.style.height = `${MAP.height}px`;
    gridSvg.style.width = `${MAP.width}px`;
    gridSvg.style.height = `${MAP.height}px`;
    gridSvg.setAttribute("viewBox", `0 0 ${MAP.width} ${MAP.height}`);

    const images = MAP.images?.length
      ? MAP.images
      : MAP.image
        ? [{ src: MAP.image, x: 0, y: 0, width: MAP.width, height: MAP.height }]
        : [];
    for (const extra of world.querySelectorAll("img.map-sheet")) extra.remove();
    if (images.length) {
      const primary = images[0];
      mapImage.src = resolveMapImage(primary.src);
      mapImage.style.left = `${primary.x || 0}px`;
      mapImage.style.top = `${primary.y || 0}px`;
      mapImage.style.width = `${primary.width || MAP.width}px`;
      mapImage.style.height = `${primary.height || MAP.height}px`;
      for (const image of images.slice(1)) {
        const element = document.createElement("img");
        element.className = "map-sheet";
        element.draggable = false;
        element.alt = map.title || "map sheet";
        element.src = resolveMapImage(image.src);
        element.style.left = `${image.x || 0}px`;
        element.style.top = `${image.y || 0}px`;
        element.style.width = `${image.width || MAP.width}px`;
        element.style.height = `${image.height || MAP.height}px`;
        world.insertBefore(element, gridSvg);
      }
    }

    gridSvg.replaceChildren();
    buildGrid();
  }

  async function refreshMapMetadata() {
    try {
      const result = await fetchEngineJson("/map");
      if (result?.map) applyMapDefinition(result.map);
      const title = await fetchEngineJson("/title");
      if (title?.title?.sideLabels) {
        state.sideLabels = { ...title.title.sideLabels };
      }
      if (title?.assets) state.assets = { ...state.assets, ...title.assets };
    } catch (error) {
      log(`读取地图/作品元数据失败，继续使用内置地图参数：${error.message}`);
    }
  }

  function applyScenarioMetadata(metadata) {
    if (!metadata) return;
    if (Array.isArray(metadata.sides) && metadata.sides.length) {
      state.sides = [...metadata.sides];
    }
    if (metadata.sideLabels) {
      state.sideLabels = { ...state.sideLabels, ...metadata.sideLabels };
    }
    if (metadata.sideColors) {
      state.sideColors = { ...state.sideColors, ...metadata.sideColors };
    }
    if (metadata.assets) {
      state.assets = { ...state.assets, ...metadata.assets };
    }
  }

  function updateStepLossBadge(element, unit, engineUnit) {
    const badge = element.querySelector(".step-loss-badge");
    if (!badge) return;
    const losses = Number(engineUnit?.stepLosses || 0);
    if (losses <= 0) {
      badge.classList.add("hidden");
      badge.replaceChildren();
      return;
    }
    const id = sideId(unit.side);
    const stepLoss = state.assets?.stepLoss;
    const suffix = stepLoss?.bySide?.[id] ?? (id === "axis" ? "X" : "A");
    const level = Math.min(3, losses);
    badge.replaceChildren();
    const image = document.createElement("img");
    const pattern = stepLoss?.pattern ?? "steploss {level} {suffix}.png";
    const file = pattern
      .replaceAll("{level}", String(level))
      .replaceAll("{suffix}", String(suffix))
      .replaceAll("{side}", id);
    const root = stepLoss?.root ?? state.assets?.unitImageRoot ?? "";
    image.src = /^(?:https?:|data:|\.{1,2}\/|\/)/i.test(file)
      ? encodeURI(file)
      : encodeURI(`${root}${file}`);
    image.alt = `损失 ${losses} 步`;
    image.draggable = false;
    badge.appendChild(image);
    if (losses > 3) {
      const extra = document.createElement("span");
      extra.textContent = `+${losses - 3}`;
      badge.appendChild(extra);
    }
    badge.title = `损失 ${losses} 步`;
    badge.classList.remove("hidden");
  }

  function ensureMarkerImage(badge, src, alt) {
    const existing = badge.querySelector("img");
    if (existing && existing.dataset.src === src) return;
    badge.replaceChildren();
    const image = document.createElement("img");
    image.dataset.src = src;
    image.src = encodeURI(src);
    image.alt = alt;
    image.draggable = false;
    badge.appendChild(image);
  }

  function updateStatusBadges(element, unit, engineUnit) {
    const sideSuffix = sideId(unit.side);
    const dgBadge = element.querySelector(".dg-badge");
    if (dgBadge) {
      if (engineUnit?.disrupted) {
        ensureMarkerImage(
          dgBadge,
          markerImageSrc("dg", sideSuffix) || `./assets/markers/dg-${sideSuffix}.png`,
          "DG 混乱标记",
        );
        dgBadge.title = "DG（混乱）：战斗/射击值减半，MA 减半";
        dgBadge.classList.remove("hidden");
      } else {
        dgBadge.replaceChildren();
        dgBadge.classList.add("hidden");
      }
    }
    const reserveBadge = element.querySelector(".reserve-badge");
    if (reserveBadge) {
      if (engineUnit?.mode === "reserve") {
        ensureMarkerImage(
          reserveBadge,
          markerImageSrc("reserve", sideSuffix) || `./assets/markers/reserve-${sideSuffix}.png`,
          "预备标记",
        );
        reserveBadge.title = `预备（${engineUnit.reserveFace === "movement" ? "运动面" : "战斗面"}）`;
        reserveBadge.classList.remove("hidden");
      } else {
        reserveBadge.replaceChildren();
        reserveBadge.classList.add("hidden");
      }
    }
  }

  function stepLossText(engineUnit) {
    if (!engineUnit) return "—";
    const remaining = Math.max(0, engineUnit.steps - engineUnit.stepLosses);
    return engineUnit.stepLosses > 0
      ? `×${engineUnit.stepLosses}（剩余 ${remaining}/${engineUnit.steps} 步）`
      : `无（${remaining}/${engineUnit.steps} 步）`;
  }

  function modeLabel(mode) {
    if (mode === "movement") return "运动模式";
    if (mode === "combat") return "战斗模式";
    if (mode === "reserve") return "预备模式";
    return mode || "—";
  }

  function movementTypeLabel(type) {
    return { leg: "步行", track: "履带", truck: "卡车" }[type] || type || "—";
  }

  function engineFaceMode(engineUnit, mode = engineUnit?.mode) {
    if (mode === "reserve") {
      return engineUnit.mode === "reserve"
        ? (engineUnit.reserveFace || "combat")
        : (engineUnit.mode || "combat");
    }
    return mode || "combat";
  }

  function faceBaseMa(engineUnit, faceMode) {
    if (faceMode === "movement") return engineUnit.moveModeMA ?? engineUnit.movementAllowance;
    if (engineUnit.movementAllowance <= 0) return 0;
    return engineUnit.moveModeMA === undefined
      ? Math.floor(engineUnit.movementAllowance / 2)
      : engineUnit.movementAllowance;
  }

  function modeStats(engineUnit, mode) {
    const faceMode = engineFaceMode(engineUnit, mode);
    const baseMa = faceBaseMa(engineUnit, faceMode);
    const ma = mode === "reserve" ? Math.floor(baseMa / 4) : baseMa;
    return {
      ma,
      attack: faceMode === "movement" && engineUnit.moveModeAttack !== undefined ? engineUnit.moveModeAttack : engineUnit.attack,
      defense: faceMode === "movement" && engineUnit.moveModeDefense !== undefined ? engineUnit.moveModeDefense : engineUnit.defense,
      movementType: faceMode === "movement" && engineUnit.moveModeMovementType ? engineUnit.moveModeMovementType : engineUnit.movementType,
    };
  }

  function isGroundAttackPhase() {
    return state.engine.phase === "combat" || state.engine.phase === "exploit";
  }

  function engineCanMoveNow(engineUnit) {
    if (!engineUnit || engineUnit.side !== state.engine.side) return false;
    if (engineUnit.type === "aircraft") return false;
    if (state.engine.phase === "movement") return true;
    if (state.engine.phase === "reaction") return Boolean(engineUnit.releasedReserve);
    if (state.engine.phase === "exploit") return Boolean(engineUnit.releasedReserve || engineUnit.exploitMode);
    return false;
  }

  function engineCanGroundAttackNow(engineUnit) {
    if (!isEngineCombatUnit(engineUnit) || engineUnit.side !== state.engine.side) return false;
    if (engineUnit.mode === "reserve") return false;
    if (state.engine.phase === "combat") return true;
    if (state.engine.phase === "exploit") return Boolean(engineUnit.releasedReserve || engineUnit.exploitMode);
    return false;
  }

  function engineCanOverrunNow(engineUnit) {
    if (!isEngineCombatUnit(engineUnit) || engineUnit.side !== state.engine.side) return false;
    if (engineUnit.mode === "reserve") return false;
    if (state.engine.phase === "movement") return true;
    if (state.engine.phase === "reaction") return Boolean(engineUnit.releasedReserve);
    if (state.engine.phase === "exploit") return Boolean(engineUnit.releasedReserve || engineUnit.exploitMode);
    return false;
  }

  function engineCanBarrageNow(engineUnit) {
    if (!engineUnit || !engineUnit.hex || engineUnit.side !== state.engine.side) return false;
    if (!(engineUnit.barrage > 0)) return false;
    if (engineUnit.mode === "reserve") return false;
    if (state.engine.phase === "combat") return true;
    if (state.engine.phase === "reaction") return Boolean(engineUnit.releasedReserve);
    if (state.engine.phase === "exploit") return Boolean(engineUnit.releasedReserve || engineUnit.exploitMode);
    return false;
  }

  function barrageFiredThisPhase(unitId) {
    return (state.engine.barrages || []).some(record =>
      record.turn === state.engine.turn
      && record.phase === state.engine.phase
      && (record.unitIds || []).includes(String(unitId)));
  }

  function selectionBarrageUnitIds() {
    return selectionUnitIds().filter(unitId => {
      const unit = state.engine.unitsById.get(unitId);
      return unit && engineCanBarrageNow(unit);
    });
  }

  function refreshSelectedEngineFields(engineUnit) {
    const setText = (id, text) => {
      const element = document.getElementById(id);
      if (element) element.textContent = text;
    };
    const select = document.getElementById("unitModeSelect");
    if (!engineUnit) {
      for (const id of ["unitNationality", "unitSteps", "unitCombat", "unitAr", "unitMa", "unitMoveType", "unitBarrage", "unitAirValues", "unitAirRange", "unitSupply", "unitFuel", "unitFortLevel", "unitFacility", "unitStepLoss", "unitFlags"]) {
        setText(id, "—");
      }
      if (select) {
        select.disabled = true;
        select.title = "该算子不在引擎剧本中";
      }
      const reserveHexButton = document.getElementById("hexReserveBtn");
      if (reserveHexButton) {
        reserveHexButton.disabled = true;
        reserveHexButton.title = "该算子不在引擎剧本中";
      }
      document.getElementById("spSupplyPanel")?.classList.add("hidden");
      document.getElementById("transportPanel")?.classList.add("hidden");
      document.getElementById("dumpActionPanel")?.classList.add("hidden");
      return;
    }

    const stats = modeStats(engineUnit, engineUnit.mode);
    const remaining = Math.max(0, engineUnit.steps - engineUnit.stepLosses);
    setText("unitNationality", engineUnit.nationality || "—");
    setText("unitSteps", `${remaining}/${engineUnit.steps} 步`);
    setText(
      "unitCombat",
      engineUnit.mode === "reserve"
        ? `攻— / 防${stats.defense / 2}（预备减半）`
        : `攻${stats.attack} / 防${stats.defense}`,
    );
    setText("unitAr", `AR${engineUnit.actionRating}${engineUnit.disrupted ? "（扰乱 -1）" : ""}`);
    setText("unitMa", `MA ${engineUnit.remainingMA}/${stats.ma}`);
    setText("unitMoveType", movementTypeLabel(stats.movementType));
    const fortLevel = engineUnit.hex ? (state.fortLevels?.[engineUnit.hex] || 0) : 0;
    setText("unitFortLevel", engineUnit.hex ? `${engineUnit.hex} · ${fortLevel > 0 ? `${fortLevel} 级` : "无工事"}` : "—");
    const hex = engineUnit.hex;
    const facilityParts = [];
    if (hex) {
      const railGauge = state.engine.railGauge?.hexes?.[hex] ?? state.engine.railGauge?.default;
      if (railGauge && state.engine.railGauge?.hexes?.[hex]) {
        facilityParts.push(`铁路轨距 ${railGauge}`);
      }
      const airbase = (state.engine.airbases || []).find(base => base.hex === hex);
      if (airbase) {
        facilityParts.push(`机场 ${sideDisplayName(airbase.side)} Lv${airbase.level}${airbase.airstrip ? "（简易）" : ""}`);
      }
      const portSide = state.engine.portControl?.[hex];
      if (portSide) {
        const damage = state.engine.portDamage?.[hex] || 0;
        facilityParts.push(`港口 ${sideDisplayName(portSide)} · 损伤 ${damage}/4`);
      }
    }
    setText("unitFacility", facilityParts.length ? facilityParts.join(" · ") : "—");
    if (engineUnit.barrage > 0) {
      const rangeText = engineUnit.barrageRange ? `${engineUnit.barrageRange} 格` : "缺射程数据";
      const value = engineUnit.disrupted ? Math.floor(engineUnit.barrage / 2) : engineUnit.barrage;
      const fired = barrageFiredThisPhase(engineUnit.id) ? " · 本阶段已射击" : "";
      setText("unitBarrage", `射击 ${value}${engineUnit.disrupted ? `（印刷 ${engineUnit.barrage}，DG 减半）` : ""} · 射程 ${rangeText}${fired}`);
    } else {
      setText("unitBarrage", "—");
    }
    if (engineUnit.type === "aircraft") {
      const ac = engineUnit.stepLosses > 0 && engineUnit.airCombatBack !== undefined
        ? engineUnit.airCombatBack
        : engineUnit.airCombat;
      const ab = engineUnit.stepLosses > 0 && engineUnit.airBarrageBack !== undefined
        ? engineUnit.airBarrageBack
        : engineUnit.airBarrage;
      const acText = engineUnit.airCombatParenthesized ? `(${ac})` : String(ac ?? 0);
      setText("unitAirValues", `空战 ${acText} / 空射 ${ab ?? 0}${engineUnit.tankBuster ? " · 坦克克星" : ""}${engineUnit.lowAltitudeCapable ? " · 低空" : ""}`);
      setText("unitAirRange", `航程 ${engineUnit.airRange ?? 0} · 基地 ${engineUnit.baseHex || "—"} · ${engineUnit.active ? "活跃" : "不活跃"}${engineUnit.airTransportCapacity ? ` · 运力 ${engineUnit.airTransportCapacity}T` : ""}`);
    } else {
      setText("unitAirValues", "—");
      setText("unitAirRange", "—");
    }
    const supplyText = engineUnit.supplied
      ? (engineUnit.supplySourceId === "non-combat"
        ? "无需补给（非战斗单位）"
        : engineUnit.supplyMethod === "sp"
          ? `有补给（吃 SP${engineUnit.supplySourceId ? ` · ${engineUnit.supplySourceId}` : ""}）`
          : `有补给${engineUnit.supplySourceId ? ` · 源 ${engineUnit.supplySourceId}` : ""}`)
      : "断补给";
    setText("unitSupply", supplyText);
    document.getElementById("unitSupply")?.classList.toggle("bad", !engineUnit.supplied);
    const fuel = state.fuelByUnit.get(String(engineUnit.id));
    const fuelText = !fuel
      ? (engineUnit.fueled ? "已加油" : "—")
      : engineUnit.type === "headquarters"
        ? (fuel.fueled ? "已加油（HQ · 本回合）" : "HQ 尚未加油（1SP）")
        : engineUnit.type === "formation"
          ? (engineUnit.formation
            ? (fuel.fueled ? "编队已加油（本回合）" : "编队未加油（1SP）")
            : "无需加油（无编队归属的标记）")
        : !fuel.needsFuel
          ? "不需要（步行单位）"
          : fuel.fueled
            ? (fuel.method === "hq"
              ? `已加油（HQ ${engineUnitName(fuel.hqUnitId || fuel.sourceId)} 投递范围）`
              : fuel.method === "formation"
                ? "已加油（编队 · 本回合）"
              : "已加油（单单位 · 本阶段）")
            : "需要加油（右键单位加油 1T）";
    setText("unitFuel", fuelText);
    document.getElementById("unitFuel")?.classList.toggle("bad", Boolean(fuel?.needsFuel && !fuel.fueled));
    setText("unitStepLoss", stepLossText(engineUnit));
    const flags = [];
    if (engineUnit.mode === "reserve") {
      flags.push(`预备（${modeLabel(engineUnit.reserveFace || "combat")}面 · MA 1/4 · 防御 1/2）`);
    }
    if (engineUnit.disrupted) {
      flags.push("DG（混乱：战斗/射击值减半，MA 减半）");
    }
    if (engineUnit.releasedReserve) {
      flags.push(state.engine.phase === "reaction" ? "已释放预备（反应阶段 1/2 MA）" : "已释放预备（全额 MA）");
    }
    if (engineUnit.exploitMode) {
      flags.push(engineUnit.releasedReserve ? "进击标志" : "进击模式（1/2 MA）");
    }
    setText("unitFlags", flags.length ? flags.join(" · ") : "正常");

    if (!select) return;
    select.replaceChildren();
    for (const mode of ["combat", "movement"]) {
      const optionStats = modeStats(engineUnit, mode);
      const option = document.createElement("option");
      option.value = mode;
      option.textContent = `${modeLabel(mode)} · ${optionStats.attack}/${optionStats.defense} · MA${optionStats.ma}`;
      select.appendChild(option);
    }
    const reserveOption = document.createElement("option");
    reserveOption.value = "reserve";
    const reserveStats = modeStats(engineUnit, "reserve");
    reserveOption.textContent = `${modeLabel("reserve")} · 攻—/防${Math.floor(reserveStats.defense / 2)} · MA${reserveStats.ma}${engineUnit.reserveFace ? `（${modeLabel(engineUnit.reserveFace)}面）` : ""}`;
    select.appendChild(reserveOption);
    select.value = engineUnit.mode;
    const canChange = state.engine.phase === "movement"
      && engineUnit.side === state.engine.side
      && !engineUnit.moved
      && engineUnit.mode !== "reserve";
    select.disabled = !canChange;
    select.title = canChange
      ? "切换模式会重置该单位本阶段移动力"
      : engineUnit.mode === "reserve"
        ? "预备单位需在反应或进击阶段释放"
      : engineUnit.moved
        ? "该单位本阶段已移动，不能切换模式"
        : "只有本方移动阶段可以切换模式";
    select.onchange = () => {
      if (state.selected) changeUnitMode(state.selected, select.value);
    };
    const reserveHexButton = document.getElementById("hexReserveBtn");
    if (reserveHexButton) {
      const hex = state.selection.hexKey;
      const eligible = state.engine.phase === "movement"
        && !state.engine.pendingCombat
        && Boolean(hex)
        && friendlyStackAt(hex).some(unit => {
          const candidate = state.engine.unitsById.get(String(unit.id));
          return candidate
            && sideId(candidate.side) === sideId(state.engine.side)
            && candidate.mode !== "reserve"
            && candidate.mode !== "strategic"
            && !candidate.moved;
        });
      reserveHexButton.disabled = !eligible;
      reserveHexButton.title = eligible
        ? "把本格所有未移动的己方地面单位一起转入预备状态（敌方 ZOC 内不可，OCS 5.7c）。"
        : "需要移动阶段、选中一个己方堆叠，且至少有一个未移动的地面单位。";
    }
    renderTransportPanel(engineUnit);
    void renderSpSupplyPanel();
  }

  function hideModeMenu() {
    const menu = document.getElementById("modeMenu");
    if (menu) menu.classList.add("hidden");
  }

  function openModeMenu(clientX, clientY, unit) {
    const menu = document.getElementById("modeMenu");
    if (!menu) return;
    const engineUnit = state.engine.unitsById.get(String(unit.id));
    if (!engineUnit) {
      log("该算子不在引擎剧本中，无法切换模式。");
      return;
    }
    if (engineUnit.type === "formation") {
      if (!engineUnit.formation) {
        log("该标记没有编队归属，不能编队加油或设置跟随单位。");
        return;
      }
      if (!["movement", "reaction", "exploit"].includes(state.engine.phase)) {
        log("只有移动、反应或进击阶段可以设置编队加油或跟随单位。");
        return;
      }
      if (engineUnit.side !== state.engine.side) {
        log("只能操作本方编队标记。");
        return;
      }
      openFormationMenu(clientX, clientY, unit, engineUnit);
      return;
    }
    if (engineUnit.side !== state.engine.side) {
      log("只能操作本方单位。");
      return;
    }
    const phase = state.engine.phase;
    if (!["movement", "reaction", "exploit"].includes(phase)) {
      log("只有移动、反应或进击阶段可以执行单位操作。");
      return;
    }

    menu.replaceChildren();
    const title = document.createElement("h3");
    title.textContent = `${engineUnit.name || unit.name} · 模式与行动`;
    menu.appendChild(title);
    const note = document.createElement("div");
    note.className = "hint";
    note.textContent = phase === "movement"
      ? "移动阶段可切换战斗/运动/预备模式；切换后按新 MA 重新开始移动。"
      : phase === "reaction"
        ? "反应阶段只能释放本方的预备单位；释放后按 1/2 MA 移动和突袭，不能进行常规地面战斗。"
        : "进击阶段只有进击模式单位（1/2 MA）和已释放预备单位（全额 MA）可以行动。";
    menu.appendChild(note);

    const addButton = (label, disabled, handler, id = "") => {
      const button = document.createElement("button");
      button.type = "button";
      if (id) button.id = id;
      button.textContent = label;
      button.disabled = Boolean(disabled);
      if (disabled) button.classList.add("current");
      if (handler) {
        button.addEventListener("click", () => {
          hideModeMenu();
          handler();
        });
      }
      menu.appendChild(button);
    };

    if (phase === "movement" && engineUnit.mode !== "reserve" && !engineUnit.moved) {
      for (const mode of ["combat", "movement", "reserve"]) {
        const stats = modeStats(engineUnit, mode);
        const label = mode === "reserve"
          ? `${modeLabel(mode)} · 攻—/防${Math.floor(stats.defense / 2)} · MA${stats.ma}`
          : `${modeLabel(mode)} · 攻${stats.attack}/防${stats.defense} · MA${stats.ma}`;
        addButton(
          `${label}${engineUnit.mode === mode ? "（当前）" : ""}`,
          engineUnit.mode === mode,
          () => changeUnitMode(unit, mode),
        );
      }
    } else if (engineUnit.mode === "reserve") {
      const stats = modeStats(engineUnit, "reserve");
      const reserveNote = document.createElement("div");
      reserveNote.className = "hint";
      reserveNote.textContent = `当前为预备模式（${modeLabel(engineUnit.reserveFace || "combat")}面）：普通移动阶段 1/4 MA（${stats.ma}），防御减半，不能攻击或突袭。`;
      menu.appendChild(reserveNote);
      const canRelease = phase === "reaction" || phase === "exploit";
      addButton(
        canRelease ? "释放预备并开始移动" : "释放只能在反应或进击阶段",
        !canRelease,
        canRelease ? () => releaseReserve(unit) : null,
        "releaseReserveButton",
      );
    } else {
      const status = document.createElement("div");
      status.className = "hint";
      status.textContent = engineUnit.exploitMode
        ? "进击模式：本阶段 1/2 MA，战斗值不变。"
        : engineUnit.releasedReserve
          ? "已释放预备：本阶段使用全额 MA。"
          : "该单位本阶段不能移动或进攻。";
      menu.appendChild(status);
    }

    const fuel = engineFuelStatus(engineUnit);
    if (engineUnit.mode !== "reserve") {
      const fuelNote = document.createElement("div");
      fuelNote.className = "hint";
      fuelNote.textContent = engineUnit.type === "headquarters"
        ? "HQ 加油消耗 1SP（4T），本回合内为投递范围内的独立单位提供燃料。"
        : fuel.needsFuel
          ? (fuel.fueled
            ? `当前已加油${fuel.method === "hq"
              ? (fuel.sourceId === engineUnit.id || engineUnit.type === "headquarters"
                ? "（HQ · 本回合）"
                : `（HQ ${engineUnitName(fuel.sourceId)} 投递）`)
              : "（本阶段）"}。`
            : "履带/卡车 MP 单位必须先加油才能移动（1T）。")
          : "步行单位不需要加油。";
      menu.appendChild(fuelNote);

      if (engineUnit.type === "headquarters") {
        addButton(
          fuel.fueled ? "HQ 已加油（本回合）" : "给 HQ 加油：1SP（4T）",
          Boolean(fuel.fueled),
          () => refuelHq(unit),
          "refuelHqButton",
        );
      } else if (fuel.needsFuel) {
        addButton(
          fuel.fueled ? "已加油（无需再付）" : "加油：1T / 单位（本阶段）",
          Boolean(fuel.fueled),
          () => refuelStackUnits(unit),
          "refuelUnitButton",
        );
      }
    }

    menu.classList.remove("hidden");
    const width = menu.offsetWidth || 220;
    const height = menu.offsetHeight || 140;
    menu.style.left = `${Math.max(8, Math.min(clientX, window.innerWidth - width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(clientY, window.innerHeight - height - 8))}px`;
  }

  function engineFuelStatus(engineUnit) {
    const cached = state.fuelByUnit.get(String(engineUnit.id));
    if (cached) return cached;
    const movementType = modeStats(engineUnit, engineUnit.mode).movementType;
    return {
      unitId: String(engineUnit.id),
      needsFuel: movementType === "track" || movementType === "truck",
      fueled: Boolean(engineUnit.fueled),
      method: engineUnit.fuelMethod || null,
      sourceId: engineUnit.fuelSourceId || null,
    };
  }

  function engineUnitName(unitId) {
    if (!unitId) return "HQ";
    return state.engine.unitsById.get(String(unitId))?.name || String(unitId);
  }

  async function refuelStackUnits(unit) {
    const engineUnit = state.engine.unitsById.get(String(unit?.id));
    if (!engineUnit || state.actionBusy || !state.engine.connected) return;
    let unitIds = selectionUnitIds();
    if (!unitIds.includes(String(engineUnit.id))) unitIds = [String(engineUnit.id)];
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "REFUEL_UNIT", unitIds }),
      });
      syncEngineState(result.state);
      logCombatEvents(result.events || []);
      log(`${engineUnit.name} 加油完成：${unitIds.length} 个算子各消耗 1T。`);
      await refreshFuelStatus();
      if (state.selected) showSelectionPanel(state.selected);
      await renderLegalMoves();
    } catch (error) {
      log(`加油被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  async function refuelHq(unit) {
    const engineUnit = state.engine.unitsById.get(String(unit?.id));
    if (!engineUnit || state.actionBusy || !state.engine.connected) return;
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "REFUEL_HQ", hqUnitId: String(engineUnit.id) }),
      });
      syncEngineState(result.state);
      logCombatEvents(result.events || []);
      log(`HQ ${engineUnit.name} 已消耗 1SP 加油；投递范围内的独立单位本回合可移动。`);
      await refreshFuelStatus();
      if (state.selected) showSelectionPanel(state.selected);
      await renderLegalMoves();
    } catch (error) {
      log(`HQ 加油被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  function openFormationMenu(clientX, clientY, unit, engineUnit) {
    const menu = document.getElementById("modeMenu");
    if (!menu) return;
    menu.replaceChildren();

    const title = document.createElement("h3");
    title.textContent = `${engineUnit.name || unit.name} · 编队`;
    menu.appendChild(title);

    const status = document.createElement("div");
    status.id = "formationFuelStatus";
    status.className = "hint";
    status.textContent = "读取编队加油范围…";
    menu.appendChild(status);

    const info = document.createElement("div");
    info.id = "formationFuelInfo";
    info.className = "hint";
    menu.appendChild(info);

    const button = document.createElement("button");
    button.type = "button";
    button.id = "refuelFormationButton";
    button.textContent = "编队加油：1SP（4T）";
    button.disabled = true;
    button.addEventListener("click", () => refuelFormation(unit));
    menu.appendChild(button);

    const anchorLabel = document.createElement("label");
    anchorLabel.textContent = "编队标记跟随单位";
    const anchorSelect = document.createElement("select");
    anchorSelect.id = "formationAnchorSelect";
    const formationUnits = state.units
      .filter(candidate => {
        const stat = state.engine.unitsById.get(String(candidate.id));
        return stat
          && stat.side === engineUnit.side
          && stat.formation === engineUnit.formation
          && stat.type !== "formation"
          && Boolean(stat.hex);
      })
      .sort((left, right) => String(left.name).localeCompare(String(right.name)));
    for (const candidate of formationUnits) {
      const stat = state.engine.unitsById.get(String(candidate.id));
      const option = document.createElement("option");
      option.value = String(candidate.id);
      option.textContent = `${candidate.name} · ${stat.hex}`;
      option.selected = String(candidate.id) === String(engineUnit.formationAnchorUnitId);
      anchorSelect.appendChild(option);
    }
    if (!formationUnits.length) {
      anchorSelect.disabled = true;
      const option = document.createElement("option");
      option.textContent = "无可跟随的单位";
      anchorSelect.appendChild(option);
    }
    anchorSelect.addEventListener("change", () => {
      if (anchorSelect.value) setFormationAnchor(unit, anchorSelect.value);
    });
    anchorLabel.appendChild(anchorSelect);
    menu.appendChild(anchorLabel);

    const note = document.createElement("div");
    note.className = "hint";
    note.textContent = "标记不会独立移动；它会跟随所选单位。编队加油只覆盖能从同一补给堆/HQ 取油的部分。";
    menu.appendChild(note);

    menu.classList.remove("hidden");
    const width = menu.offsetWidth || 260;
    const height = menu.offsetHeight || 180;
    menu.style.left = `${Math.max(8, Math.min(clientX, window.innerWidth - width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(clientY, window.innerHeight - height - 8))}px`;
    void refreshFormationMenuQuote(engineUnit.id);
  }

  async function refreshFormationMenuQuote(markerId) {
    const status = document.getElementById("formationFuelStatus");
    const info = document.getElementById("formationFuelInfo");
    const button = document.getElementById("refuelFormationButton");
    if (!status || !info || !button) return;
    try {
      const quote = await fetchEngineJson(`/formation-fuel-quote?marker=${encodeURIComponent(markerId)}`);
      if (!quote) {
        status.textContent = "该标记没有对应编队。";
        button.disabled = true;
        return;
      }
      if (quote.reason === "already-fueled") {
        status.textContent = "本回合已编队加油。";
        button.disabled = true;
      } else if (quote.reason === "no-fuelable-units") {
        status.textContent = "编队内没有需要加油的履带/卡车单位。";
        button.disabled = true;
      } else if (!quote.canPay) {
        status.textContent = quote.reason === "no-common-source"
          ? "没有单一补给堆能覆盖需要加油的单位；可先用单单位模式。"
          : "没有可支付 1SP 的共同补给堆。";
        button.disabled = true;
      } else {
        const skipped = quote.skippedUnitIds?.length || 0;
        status.textContent = `可编队加油 ${quote.fuelUnitIds.length} 个单位${skipped ? `；${skipped} 个需单单位模式` : ""}。`;
        const dump = (state.dumps || []).find(item => String(item.id) === String(quote.dumpId));
        const route = quote.via === "hq" ? `HQ ${engineUnitName(quote.hqUnitId)} 投递` : "直接拖取";
        info.textContent = `${dump?.hex || quote.dumpId} · ${route} · 堆内 ${quote.availableT}T`;
        button.disabled = false;
      }
    } catch (error) {
      status.textContent = `读取编队加油范围失败：${error.message}`;
      button.disabled = true;
    }
  }

  async function refuelFormation(unit) {
    const engineUnit = state.engine.unitsById.get(String(unit?.id));
    if (!engineUnit || state.actionBusy || !state.engine.connected) return;
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "REFUEL_FORMATION", formationMarkerId: String(engineUnit.id) }),
      });
      syncEngineState(result.state);
      logCombatEvents(result.events || []);
      const event = (result.events || []).find(item => item.type === "FORMATION_FUELED");
      if (event) {
        const skipped = event.skippedUnitIds?.length || 0;
        log(`${event.formation} 编队加油：${event.unitIds.length} 个单位，消耗 1SP（4T）${skipped ? `；${skipped} 个需单单位模式` : ""}。`);
      }
      await refreshFuelStatus();
      if (state.selected) showSelectionPanel(state.selected);
      await renderLegalMoves();
      hideModeMenu();
    } catch (error) {
      log(`编队加油被规则引擎拒绝：${error.message}`);
      void refreshFormationMenuQuote(engineUnit.id);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  async function setFormationAnchor(markerUnit, anchorUnitId) {
    const marker = state.engine.unitsById.get(String(markerUnit?.id));
    const anchor = state.engine.unitsById.get(String(anchorUnitId));
    if (!marker || !anchor || state.actionBusy || !state.engine.connected) return;
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "SET_FORMATION_ANCHOR",
          formationMarkerId: String(marker.id),
          anchorUnitId: String(anchor.id),
        }),
      });
      syncEngineState(result.state);
      log(`${marker.name} 现在跟随 ${anchor.name}（${anchor.hex}）。`);
      if (state.selected) showSelectionPanel(state.selected);
      applyStackVisuals();
    } catch (error) {
      log(`设置编队跟随单位失败：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  async function changeUnitMode(unit, mode) {
    const engineUnit = state.engine.unitsById.get(String(unit?.id));
    if (!engineUnit || state.actionBusy || !state.engine.connected) return;
    if (engineUnit.mode === mode) return;
    if (state.engine.phase !== "movement") {
      log("只有移动阶段可以切换模式。");
      return;
    }
    if (engineUnit.moved) {
      log("该单位本阶段已移动，不能切换模式。");
      if (state.selected) showSelectionPanel(state.selected);
      return;
    }
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "CHANGE_MODE", unitId: String(engineUnit.id), mode }),
      });
      syncEngineState(result.state);
      hideModeMenu();
      state.selected = unit;
      showSelectionPanel(unit);
      updateStackList();
      const updated = state.engine.unitsById.get(String(unit.id));
      const updatedMa = updated ? modeStats(updated, updated.mode).ma : engineUnit.movementAllowance;
      log(`${engineUnit.name} 切换为${modeLabel(mode)}（MA ${updatedMa}）。`);
      await renderLegalMoves();
    } catch (error) {
      log(`模式切换被规则引擎拒绝：${error.message}`);
      if (state.selected) showSelectionPanel(state.selected);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  async function reserveWholeHex() {
    const hex = state.selection.hexId;
    if (!hex || state.actionBusy || !state.engine.connected) return;
    if (state.engine.phase !== "movement") {
      log("只有移动阶段可以把整格转入预备。");
      return;
    }
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "RESERVE_HEX", hex }),
      });
      syncEngineState(result.state);
      const event = (result.events || []).find(item => item.type === "HEX_RESERVED");
      const changed = event?.unitIds?.length || 0;
      const skipped = event?.skipped?.length || 0;
      log(`整格预备：${hex} 共 ${changed} 个单位转入预备${skipped ? `，跳过 ${skipped} 个（已移动/已预备/战略模式）` : ""}。`);
      if (state.selected) showSelectionPanel(state.selected);
      updateStackList();
      applyStackVisuals();
      await renderLegalMoves();
    } catch (error) {
      log(`整格预备被规则引擎拒绝：${error.message}`);
      if (state.selected) showSelectionPanel(state.selected);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  async function releaseReserve(unit) {
    const engineUnit = state.engine.unitsById.get(String(unit?.id));
    if (!engineUnit || state.actionBusy || !state.engine.connected) return;
    if (state.engine.phase !== "reaction" && state.engine.phase !== "exploit") {
      log("预备单位只能在反应阶段或进击阶段释放。");
      return;
    }
    let unitIds = selectionUnitIds()
      .filter(unitId => state.engine.unitsById.get(unitId)?.mode === "reserve");
    if (!unitIds.includes(String(engineUnit.id))) unitIds = [String(engineUnit.id)];
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "RELEASE_RESERVE", unitIds }),
      });
      syncEngineState(result.state);
      logCombatEvents(result.events || []);
      const event = result.events?.find(item => item.type === "RESERVE_RELEASED");
      if (event) {
        log(`${event.unitIds.length} 个预备单位已释放：${phaseLabel(event.phase)} · ${event.movementAllowance} MA。`);
      }
      const releasedIds = new Set((event?.unitIds || unitIds).map(String));
      state.selection.picked = new Set(releasedIds);
      if (isGroundAttackPhase()) state.attackSet = new Set(releasedIds);
      state.selected = unit;
      showSelectionPanel(unit);
      updateStackList();
      await renderLegalMoves();
      renderCombats();
    } catch (error) {
      log(`释放预备被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  /**
   * Reinforcements, rebuilt units, and split units are created by the engine
   * after the initial VSAV counter import. They still carry the template's
   * artwork, so the map DOM is extended from the engine list on every sync.
   */
  function syncEngineUnitDom(engineUnits = []) {
    const known = new Set(state.units.map(unit => String(unit.id)));
    let added = false;
    for (const engineUnit of engineUnits) {
      const id = String(engineUnit.id);
      if (known.has(id) || !engineUnit.hex) continue;
      // Air-HQ markers have their own map layer and are not ground counters.
      if (engineUnit.airHQCommand) continue;
      const globalHex = dHexToGlobal(engineUnit.hex);
      if (!globalHex) continue;
      const center = hexCenter(globalHex.col, globalHex.row);
      const source = rawMapUnits.find(unit => String(unit.id) === id);
      const unit = {
        id: engineUnit.id,
        name: engineUnit.name || source?.name || id,
        side: engineUnit.side,
        factory: source?.factory || "engine",
        image: engineUnit.image || source?.image || "",
        backImage: engineUnit.backImage || source?.backImage || "",
        location: "Main Map",
        locationKind: "map",
        x: center.x,
        y: center.y,
        zorder: source?.zorder || engineUnit.zorder || 1000,
      };
      const element = createUnitElement(unit);
      unitElements.set(unit, element);
      unitsLayer.appendChild(element);
      state.units.push(unit);
      known.add(id);
      added = true;
    }
    if (added) {
      applyStackVisuals();
      updateCounts();
    }
  }

  function applyEngineUnitState(engineUnits = []) {
    state.engine.unitsById = new Map(engineUnits.map(unit => [String(unit.id), unit]));
    let positionsChanged = false;
    for (const [unit, element] of unitElements) {
      const engineUnit = state.engine.unitsById.get(String(unit.id));
      if (!engineUnit) continue;
      if (engineUnit.hex) {
        const currentHex = pointToHex(unit.x, unit.y).id;
        if (currentHex !== engineUnit.hex) {
          const globalHex = dHexToGlobal(engineUnit.hex);
          if (globalHex) {
            const center = hexCenter(globalHex.col, globalHex.row);
            unit.x = center.x;
            unit.y = center.y;
            element.style.left = `${unit.x}px`;
            element.style.top = `${unit.y}px`;
            positionsChanged = true;
          }
        }
      }
      applyUnitFace(element.querySelector("img"), unit, engineUnit);
      element.classList.toggle('engine-step-loss', engineUnit.stepLosses > 0);
      element.classList.toggle('engine-disrupted', Boolean(engineUnit.disrupted));
      element.classList.toggle('engine-moved', Boolean(engineUnit.moved));
      element.classList.toggle('engine-oos', engineUnit.type !== "aircraft" && !engineUnit.supplied);
      element.classList.toggle('engine-air', engineUnit.type === "aircraft");
      element.classList.toggle('engine-air-inactive', engineUnit.type === "aircraft" && !engineUnit.active);
      element.classList.toggle('engine-reserve', engineUnit.mode === 'reserve');
      element.classList.toggle('engine-released', Boolean(engineUnit.releasedReserve));
      element.classList.toggle('engine-exploit', Boolean(engineUnit.exploitMode));
      updateStatusBadges(element, unit, engineUnit);
      const fuel = state.fuelByUnit.get(String(engineUnit.id));
      element.classList.toggle('engine-fueled', fuel ? fuel.fueled : Boolean(engineUnit.fueled));
      if (engineUnit.type === "aircraft") {
        const badge = element.querySelector(".step-loss-badge");
        if (badge) {
          badge.classList.add("hidden");
          badge.replaceChildren();
        }
      } else {
        updateStepLossBadge(element, unit, engineUnit);
      }
      const fuelStatus = fuel
        ? (fuel.needsFuel ? (fuel.fueled ? '已加油' : '需加油') : '')
        : (engineUnit.fueled ? '已加油' : '');
      const status = [
        `${Math.max(0, engineUnit.steps - engineUnit.stepLosses)}/${engineUnit.steps} 步`,
        `AR${engineUnit.actionRating}`,
        engineUnit.mode,
        engineUnit.mode === 'reserve' ? '预备' : '',
        engineUnit.releasedReserve ? '已释放预备' : '',
        engineUnit.exploitMode ? '进击' : '',
        engineUnit.supplied ? '补给' : '断补给',
        fuelStatus,
        engineUnit.moved ? '已移动' : '',
        engineUnit.zocStopped ? 'ZOC停止' : '',
        engineUnit.type === 'aircraft' ? (engineUnit.active ? '活跃' : '不活跃') : '',
        engineUnit.type === 'aircraft' && engineUnit.baseHex ? `基地 ${engineUnit.baseHex}` : '',
      ].filter(Boolean).join(' · ');
      element.dataset.engineStatus = status;
      element.title = `${unit.name || unit.factory}\n${status}${engineUnit.disrupted ? ' · 被扰乱' : ''}`;
      if (state.selected && String(state.selected.id) === String(engineUnit.id)) {
        refreshSelectedEngineFields(engineUnit);
      }
    }
    if (positionsChanged) applyStackVisuals();
  }

  function syncEngineState(engineState) {
    applyScenarioMetadata(engineState);
    const previousPhase = state.engine.phase;
    const nextPhase = engineState?.phase || state.engine.phase;
    if (previousPhase && nextPhase && previousPhase !== nextPhase) {
      state.air.mode = null;
      state.air.buildMode = false;
      state.air.planMode = false;
      state.air.hqDropId = null;
      state.air.hqMoveId = null;
      state.air.cargoUnitIds.clear();
      state.fortMode = null;
      state.airbaseDowngradeMode = false;
    }
    state.engine.connected = true;
    state.engine.scenario = engineState?.scenarioId || state.engine.scenario;
    state.engine.phase = nextPhase;
    state.engine.side = engineState?.currentSide || state.engine.side;
    state.engine.turnSide = engineState?.turnSide || state.engine.turnSide || state.engine.side;
    state.engine.turn = engineState?.turn ?? state.engine.turn;
    state.engine.weather = engineState?.weather || state.engine.weather;
    state.engine.flightWeather = engineState?.flightWeather || state.engine.flightWeather;
    state.engine.pendingCombat = engineState?.pendingCombat ?? null;
    state.engine.pendingTransportDisplacements = engineState?.pendingTransportDisplacements || [];
    state.engine.pendingReinforcements = engineState?.pendingReinforcements || [];
    state.engine.barrages = engineState?.barrages || [];
    state.engine.airbases = engineState?.airbases || [];
    state.engine.railGauge = engineState?.railGauge || null;
    state.engine.portControl = engineState?.portControl || {};
    state.engine.portDamage = engineState?.portDamage || {};
    state.engine.phaseStartHexes = engineState?.phaseStartHexes || {};
    state.engine.dumpDestructionAttempts = engineState?.dumpDestructionAttempts || [];
    state.fortLevels = engineState?.fortLevels || {};
    state.engine.titleRules = engineState?.titleRules ?? state.engine.titleRules;
    syncEngineUnitDom(engineState?.units || []);
    applyEngineUnitState(engineState?.units || []);
    renderDumps(engineState?.supplyDumps || []);
    updateEngineStatus();
    renderCombatChoice();
    renderAttackPrep();
    renderBarragePrep();
    renderTransportDisplacement();
    renderReinforcementPanel();
    void renderZocOverlay();
    void renderAirPanel();
    void renderSupplyOverlay();
    void renderSupplyRangeOverlay();
    void refreshFuelStatus();
    void renderSpSupplyPanel();
  }

  async function refreshFuelStatus() {
    if (!state.engine.connected) return;
    const requestToken = ++state.fuelRequest;
    const side = state.engine.side || state.sides[0];
    if (!side) return;
    try {
      const result = await fetchEngineJson(`/fuel-status?side=${encodeURIComponent(side)}`);
      if (requestToken !== state.fuelRequest) return;
      state.fuelByUnit = new Map((result.units || []).map(status => [String(status.unitId), status]));
      state.fuelHqById = new Map((result.hqs || []).map(hq => [String(hq.unitId), hq]));
      applyEngineUnitState([...state.engine.unitsById.values()]);
    } catch (error) {
      if (requestToken === state.fuelRequest) log(`读取加油状态失败：${error.message}`);
    }
  }

  async function refreshEngineState() {
    const health = await fetchEngineJson("/health");
    applyScenarioMetadata(health);
    state.engine.connected = true;
    state.engine.scenario = health.scenario || state.engine.scenario;
    state.engine.phase = health.phase || state.engine.phase;
    state.engine.side = health.side || state.engine.side;
    state.engine.turnSide = health.turnSide || state.engine.turnSide || state.engine.side;
    state.engine.turn = health.turn ?? state.engine.turn;
    state.engine.weather = health.weather || state.engine.weather;
    state.engine.flightWeather = health.flightWeather || state.engine.flightWeather;
    updateEngineStatus();
    return health;
  }

  async function refreshOverstack() {
    const statusElement = document.getElementById("overstackStatus");
    const button = document.getElementById("dismissOverstack");
    if (!statusElement || !button) return;
    if (!state.engine.connected) {
      statusElement.textContent = "引擎未连接。";
      button.disabled = true;
      return;
    }
    try {
      const result = await fetchEngineJson("/overstack");
      const overstack = result.hexes || [];
      if (!overstack.length) {
        statusElement.textContent = `无超叠（上限 ${result.stackLimit} RE）。`;
      } else {
        statusElement.textContent = overstack
          .map(info => `${info.hex} ${info.points}/${info.limit} RE`)
          .join(" · ");
      }
      statusElement.classList.toggle('bad', overstack.length > 0);
      button.disabled = overstack.length === 0;
    } catch (error) {
      statusElement.textContent = `读取超叠失败：${error.message}`;
      button.disabled = true;
    }
  }

  async function dismissOverstack() {
    const button = document.getElementById("dismissOverstack");
    if (!state.engine.connected || button?.disabled) return;
    button.disabled = true;
    try {
      const overstack = await fetchEngineJson("/overstack");
      const info = (overstack.hexes || [])[0];
      if (!info) return;
      const engineState = await fetchEngineJson("/state");
      const engineById = new Map(engineState.units.map(unit => [String(unit.id), unit]));
      const activeSide = state.engine.side;
      const candidates = info.unitIds
        .map(unitId => engineById.get(String(unitId)))
        .filter(unit => unit && unit.side === activeSide)
        .sort((left, right) => right.stackPoints - left.stackPoints);
      const selectedIds = [];
      let points = info.points;
      for (const unit of candidates) {
        if (points <= engineState.stackLimit) break;
        selectedIds.push(String(unit.id));
        points -= unit.stackPoints;
      }
      if (points > engineState.stackLimit) {
        throw new Error("无法从当前格选出足够 RE；请手动通过 API 或先选择要移除的算子。");
      }

      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "DISMISS_OVERSTACK", hex: info.hex, unitIds: selectedIds }),
      });
      const removedIds = new Set(selectedIds);
      for (const unit of [...state.units]) {
        if (!removedIds.has(String(unit.id))) continue;
        unitElements.get(unit)?.remove();
        unitElements.delete(unit);
        state.units.splice(state.units.indexOf(unit), 1);
      }
      applyStackVisuals();
      syncEngineState(result.state);
      updateCounts();
      const dismissed = result.events?.find(event => event.type === "OVERSTACK_DISMISSED");
      if (dismissed) log(`OVERSTACK_DISMISSED ${dismissed.hex} → ${dismissed.pointsAfter} RE`);
      else log(`超叠已解除：${info.hex}`);
    } catch (error) {
      log(`超叠解除被引擎拒绝：${error.message}`);
    } finally {
      await refreshOverstack();
      updateEngineStatus();
    }
  }

  function renderCombats() {
    const statusElement = document.getElementById('combatStatus');
    const listElement = document.getElementById('combatList');
    if (!statusElement || !listElement) return;
    const resolved = state.combats.filter(combat => combat.status === 'resolved').length;
    const pending = Boolean(state.engine.pendingCombat);
    statusElement.textContent = isGroundAttackPhase()
      ? `${state.combats.length} 个战斗 · ${resolved} 已结算${pending ? ' · 待选择战果' : ''}`
      : state.combats.length
        ? `本回合累计 ${state.combats.length} 个战斗 · ${resolved} 已结算`
        : '非战斗阶段';
    statusElement.classList.toggle('bad', pending);
    listElement.classList.toggle('empty', !state.combats.length);

    gridSvg.querySelectorAll('polygon.combat-target').forEach(path => path.classList.remove('combat-target'));
    listElement.innerHTML = '';
    if (!state.combats.length) {
      listElement.textContent = '本回合暂无战斗。';
      return;
    }
    state.combats.forEach(combat => {
      const globalHex = dHexToGlobal(combat.defenderHex);
      const path = globalHex && gridSvg.querySelector(`polygon[data-key="${globalHex.col}:${globalHex.row}"]`);
      const samePhase = combat.phase === state.engine.phase && combat.side === state.engine.side;
      if (path && samePhase) path.classList.add('combat-target');

      const row = document.createElement('div');
      row.className = `combat-item${combat.status === 'resolved' ? ' resolved' : ''}`;
      row.textContent = combat.status === 'declared'
        ? `${combat.id} · ${combat.attackerUnitIds.length} 攻 ${combat.attackerStrength} → ${combat.defenderHex} 防 ${combat.defenderStrength}`
        : `${combat.id} 已结算 · ${combat.defenderHex}${combat.kind === 'overrun' ? ' · 突袭' : ''}`;
      listElement.appendChild(row);
    });
  }

  async function refreshCombats() {
    if (!state.engine.connected) return;
    try {
      const result = await fetchEngineJson('/combats');
      state.combats = result.combats || [];
      if (result.pendingCombat !== undefined) state.engine.pendingCombat = result.pendingCombat;
      renderCombats();
      renderCombatChoice();
    } catch (error) {
      document.getElementById('combatStatus').textContent = `读取失败：${error.message}`;
    }
  }

  function removeEngineUnits(unitIds = []) {
    const ids = new Set(unitIds.map(String));
    for (const unit of [...state.units]) {
      if (!ids.has(String(unit.id))) continue;
      unitElements.get(unit)?.remove();
      unitElements.delete(unit);
      state.units.splice(state.units.indexOf(unit), 1);
    }
    applyStackVisuals();
  }

  function logCombatEvents(events = []) {
    for (const event of events) {
      if (event.type === 'SUPPLY_CALCULATED') {
        if (event.unsupplied?.length) {
          log(`SUPPLY_CALCULATED ${sideLabel(event.side)}：${event.supplied.length} 有补给 · ${event.unsupplied.length} 断补`);
        }
      } else if (event.type === 'SUPPLY_ATTRITION') {
        const loss = event.loss === 'all' ? '全部' : `${event.loss} 步`;
        log(`SUPPLY_ATTRITION ${event.hex}：2d6 ${event.dice[0]}+${event.dice[1]}${event.drm ? `+${event.drm}` : ''}=${event.roll} · AR列 ${event.column} · 损失 ${loss}${event.removed.length ? ` · 移除 ${event.removed.length}` : ''}`);
      } else if (event.type === 'SUPPLY_EATEN') {
        log(`SUPPLY_EATEN ${event.hex}：${event.unitIds.length} 单位 · ${event.re} RE · -${event.costT}T · 余 ${event.remainingT}T`);
      } else if (event.type === 'SUPPLY_DUMP_CAPTURED') {
        log(`SUPPLY_DUMP_CAPTURED ${event.hex}：${sideLabel(event.fromSide)} → ${sideLabel(event.toSide)}`
          + ` · 1d6=${event.roll ?? "?"} (${event.percent ?? "?"}%)`
          + ` · 夺取 ${event.capturedT ?? "?"}T · 销毁 ${event.destroyedT ?? "?"}T`);
      } else if (event.type === 'SUPPLY_DUMP_DESTROYED') {
        log(`SUPPLY_DUMP_DESTROYED ${event.hex}：${sideLabel(event.side)}补给堆被销毁`);
      } else if (event.type === 'SUPPLY_DUMP_EMPTY') {
        log(`SUPPLY_DUMP_EMPTY ${event.dumpId} @ ${event.hex}`);
      } else if (event.type === 'REINFORCEMENT_ARRIVAL_REQUIRED') {
        log(`REINFORCEMENT_PENDING ${event.reinforcementId}：${event.unitIds.length} 个单位，`
          + `点击 ${event.candidateHexes.join(" / ")} 中任一高亮格抵达。`);
      } else if (event.type === 'REINFORCEMENT_PLACED') {
        log(`REINFORCEMENT_PLACED ${event.reinforcementId} → ${event.hex}`
          + `（${event.unitIds.length} 个单位）`);
      } else if (event.type === 'REINFORCEMENT_ARRIVED') {
        log(`REINFORCEMENT_ARRIVED ${event.reinforcementId} @ ${event.hex ?? "—"}`);
      } else if (event.type === 'COMBAT_SUPPLY_PAID') {
        log(`COMBAT_SUPPLY_PAID ${event.combatId} ${event.role === 'attacker' ? '攻方' : '守方'}：-${event.costT}T（${event.dumpId} @ ${event.hex}，余 ${event.remainingT}T）`);
      } else if (event.type === 'FUEL_SUPPLY_PAID') {
        const role = event.role === 'hq' ? 'HQ' : event.role === 'formation' ? '编队' : '单位';
        log(`FUEL_SUPPLY_PAID ${role}：-${event.costT}T（${event.dumpId} @ ${event.hex}，余 ${event.remainingT}T）`);
      } else if (event.type === 'UNIT_FUELED') {
        log(`UNIT_FUELED ${event.unitIds.length} 单位（${event.method === 'hq' ? 'HQ 投递' : '单单位'}）`);
      } else if (event.type === 'HQ_FUELED') {
        log(`HQ_FUELED ${event.unitId}：-${event.costT}T（本回合投递范围加油）`);
      } else if (event.type === 'COMBAT_DECLARED') {
        log(`COMBAT_DECLARED ${event.combatId}: ${event.attackerStrength} → ${event.defenderHex}（防 ${event.defenderStrength}，${event.terrainClass}）`);
      } else if (event.type === 'COMBAT_RESOLVED') {
        const options = [
          event.attackerOption === 'pending' ? '攻方待选' : '',
          event.defenderOption === 'pending' ? '守方待选' : '',
          event.attackerOption === 'retreat' ? '攻方撤退' : '',
          event.defenderOption === 'retreat' ? '守方撤退' : '',
        ].filter(Boolean).join(' · ');
        log(`COMBAT_RESOLVED ${event.combatId}: ${event.rawResult} · 列 ${event.column} · 掷 ${event.combatRoll}${event.drm >= 0 ? '+' : ''}${event.drm} · 攻损 ${event.attackerLosses.length} · 防损 ${event.defenderLosses.length}${options ? ` · ${options}` : ''}`);
      } else if (event.type === 'COMBAT_CHOICE_REQUIRED') {
        log(`COMBAT_CHOICE_REQUIRED ${event.combatId}（${event.stage === 'advance' ? '推进' : '战果'}）`);
      } else if (event.type === 'COMBAT_CHOICE_MADE') {
        log(`COMBAT_CHOICE_MADE ${event.combatId}${event.attackerOption ? ` · 攻 ${event.attackerOption}` : ''}${event.defenderOption ? ` · 守 ${event.defenderOption}` : ''}`);
      } else if (event.type === 'UNIT_RETREAT') {
        log(`UNIT_RETREAT ${event.unitIds.length} 单位：${event.from} → ${event.to}`);
      } else if (event.type === 'UNIT_ADVANCE') {
        log(`UNIT_ADVANCE ${event.unitIds.length} 单位：${event.from} → ${event.to}`);
      } else if (event.type === 'UNIT_DISRUPTED') {
        const reason = event.reason === 'barrage'
          ? '炮兵射击'
          : event.reason === 'air'
            ? '空中射击'
            : event.reason === 'retreat-distance'
              ? '撤退 2+ 格'
              : event.reason === 'combat'
                ? '战斗结果'
                : '撤退进入敌 ZOC';
        log(`UNIT_DISRUPTED ${event.unitId} @ ${event.hex}（${reason}）`);
      } else if (event.type === 'UNIT_RECOVERED') {
        log(`UNIT_RECOVERED ${event.unitId} @ ${event.hex}（清理阶段移除 DG）`);
      } else if (event.type === 'BARRAGE_RESOLVED') {
        const losses = (event.stepLosses || []).length;
        log(`BARRAGE ${event.targetHex}：${event.unitIds.length} 门炮 · 射击 ${event.strength} · 列 ${event.column}`
          + ` · 掷 ${event.roll} → ${event.result}`
          + `${losses ? ` · 损失 ${losses} 步` : ''}`
          + `${event.dgUnitIds?.length ? ` · DG ${event.dgUnitIds.length}` : ''}`
          + ` · 耗 ${event.supplyCostT}T`);
      } else if (event.type === 'RESERVE_RELEASED') {
        log(`RESERVE_RELEASED ${event.unitIds.length} 个单位 · ${event.phase === 'reaction' ? '反应阶段 1/2 MA' : '进击阶段全额 MA'}`);
      } else if (event.type === 'RESERVE_BROKEN') {
        log(`RESERVE_BROKEN ${event.unitIds.length} 个单位（受攻击产生守方战果）`);
      } else if (event.type === 'EXPLOIT_GAINED') {
        log(`EXPLOIT_GAINED ${event.unitIds.length} 个单位（e${event.rating}）`);
      } else if (event.type === 'EXPLOIT_CLEARED') {
        log(`EXPLOIT_CLEARED ${event.unitIds.length} 个单位`);
      } else if (event.type === 'AIR_MISSION_DECLARED') {
        log(`AIR_MISSION ${AIR_MISSION_LABELS[event.missionType] || event.missionType}：${event.unitIds.length} 架 → ${event.targetHex}`);
      } else if (event.type === 'AIR_MISSION_RESOLVED') {
        log(`AIR_RESOLVED ${AIR_MISSION_LABELS[event.missionType] || event.missionType} → ${event.targetHex}：${event.result}`
          + `${event.trainbustingPlaced ? ' · 放置 TZ' : ''}${event.transportT ? ` · 运 ${event.transportT}T` : ''}${event.aborted ? ' · 中止' : ''}`);
      } else if (event.type === 'AIR_COMBAT_ROUND') {
        const round = event.round;
        log(`AIR_COMBAT 攻 ${round.attackerUnitId} vs 防 ${round.defenderUnitId}：2d6 ${round.roll}${round.drm >= 0 ? '+' : ''}${round.drm} → ${round.result}${round.lossUnitId ? ` · 损失 ${round.lossUnitId}` : ''}`);
      } else if (event.type === 'FLAK_RESOLVED') {
        log(`FLAK ${event.targetHex}：2d6+${event.modifier} = ${event.roll}${event.roll >= 11 ? ' · 命中' : ' · 无效果'}${event.lossUnitId ? ` · 受损 ${event.lossUnitId}` : ''}`);
      } else if (event.type === 'AIR_INTERCEPTED') {
        log(`AIR_INTERCEPT ${event.interceptorUnitId}：${event.survived ? '存活' : '被击落'}`);
      } else if (event.type === 'AIRCRAFT_STEP_LOSS') {
        log(`AIRCRAFT_STEP_LOSS ${event.unitId}: ${event.stepLosses}/${event.steps}（${event.reason}）`);
      } else if (event.type === 'AIRCRAFT_SERVICED') {
        log(`AIRCRAFT_SERVICED ${event.airbaseHex}：${event.unitIds.length} 架转为活跃（容量 ${event.capacity}）`);
      } else if (event.type === 'TRAINBUSTING_PLACED') {
        log(`TRAINBUSTING_PLACED ${event.hex}（${event.owner}）`);
      } else if (event.type === 'TRANSPORT_CAPTURED') {
        log(`TRANSPORT_CAPTURED ${event.transportId} @ ${event.hex}：${sideLabel(event.fromSide)} → ${sideLabel(event.toSide)}`
          + ` · 掷 ${event.roll}（${event.percent}%）`
          + ` · 夺取 ${event.capturedPoints}点/${event.capturedCargoT}T`
          + ` · 余部 ${event.displacedPoints}点/${event.displacedCargoT}T`
          + `${event.displacedTo ? ` → ${event.displacedTo}` : ''}`);
      } else if (event.type === 'TRANSPORT_DISPLACED') {
        log(`TRANSPORT_DISPLACED ${event.transportId}：${event.from} → ${event.to}`);
      } else if (event.type === 'AIRBASE_CAPTURED') {
        log(`AIRBASE_CAPTURED ${event.hex}：${event.fromSide} → ${event.toSide}`);
      } else if (event.type === 'UNIT_STEP_LOSS') {
        log(`UNIT_STEP_LOSS ${event.unitId}: ${event.stepLosses}/${event.steps}`);
      } else if (event.type === 'UNIT_REMOVED' && ['combat', 'attrition', 'air', 'airdrop', 'flak-cargo', 'airbase-capture', 'airbase-capture-no-refuge'].includes(event.reason)) {
        log(`UNIT_REMOVED ${event.unitId} @ ${event.hex}`);
      } else if (event.type === 'RULE_NOT_IMPLEMENTED') {
        log(`规则待实现：${event.rule}`);
      }
    }
  }

  function moveDomUnitsToHex(unitIds = [], hexId) {
    const globalHex = dHexToGlobal(hexId);
    if (!globalHex) return;
    const center = hexCenter(globalHex.col, globalHex.row);
    const ids = new Set(unitIds.map(String));
    for (const unit of state.units) {
      if (!ids.has(String(unit.id))) continue;
      unit.x = center.x;
      unit.y = center.y;
      const element = unitElements.get(unit);
      if (element) {
        element.style.left = `${unit.x}px`;
        element.style.top = `${unit.y}px`;
      }
    }
    applyStackVisuals();
  }

  function applyCombatOutcomeEvents(events = []) {
    const removed = new Set();
    for (const event of events) {
      if (event.type === "UNIT_REMOVED") removed.add(String(event.unitId));
      else if (event.type === "UNIT_RETREAT" || event.type === "UNIT_ADVANCE" || event.type === "OVERRUN_ADVANCE") {
        moveDomUnitsToHex(event.unitIds || [], event.to);
      }
    }
    if (removed.size) {
      removeEngineUnits([...removed]);
      if (state.selected && removed.has(String(state.selected.id))) clearSelection();
    }
    if (state.selected) {
      const engineUnit = state.engine.unitsById.get(String(state.selected.id));
      if (engineUnit?.hex) {
        const globalHex = dHexToGlobal(engineUnit.hex);
        if (globalHex) {
          state.selection.hexId = engineUnit.hex;
          state.selection.hexKey = `${globalHex.col}:${globalHex.row}`;
        }
      }
      updateSelectionAfterMove(state.selected);
    }
  }

  function clearRetreatHighlights() {
    gridSvg.querySelectorAll("polygon.retreat-target").forEach(path => {
      path.classList.remove("retreat-target");
      path.classList.remove("active");
    });
  }

  function wrapChoiceLabel(text, control) {
    const label = document.createElement("label");
    label.append(document.createTextNode(text), control);
    return label;
  }

  function chooseRetreats(pending, side) {
    if (combatChoiceValue(side, "Option") === "mixed") {
      return state.combatChoice.mixedPreview?.[side]?.retreats || [];
    }
    return side === "attacker" ? pending.attackerRetreats || [] : pending.defenderRetreats || [];
  }

  function perUnitRetreatOptions(pending, side) {
    if (combatChoiceValue(side, "Option") === "mixed") {
      const options = state.combatChoice.mixedPreview?.[side]?.unitRetreats;
      return options && Object.keys(options).length ? options : null;
    }
    const options = side === "attacker"
      ? pending.attackerUnitRetreats || null
      : pending.defenderUnitRetreats || null;
    return options && Object.keys(options).length ? options : null;
  }

  function perUnitRetreatIds(pending, side) {
    const options = perUnitRetreatOptions(pending, side);
    if (options) return Object.keys(options);
    return (side === "attacker" ? pending.attackerUnitIds : pending.defenderUnitIds) || [];
  }

  function retreatDestination(side, unitId) {
    return state.combatChoice.unitRetreats?.[side]?.[String(unitId)] ?? null;
  }

  function setRetreatDestination(side, unitId, hexId) {
    const bucket = state.combatChoice.unitRetreats?.[side];
    if (!bucket) return;
    if (hexId) bucket[String(unitId)] = hexId;
    else delete bucket[String(unitId)];
  }

  function mixedLossCount(side) {
    return Math.max(0, Number(state.combatChoice.mixedLossCount?.[side] || 0));
  }

  function mixedLossUnitIds(side) {
    return state.combatChoice.mixedLossUnitIds?.[side] || [];
  }

  function toggleMixedLossUnit(side, unitId, selected) {
    const current = new Set(mixedLossUnitIds(side));
    if (selected) current.add(unitId);
    else current.delete(unitId);
    state.combatChoice.mixedLossUnitIds[side] = [...current];
    if (combatChoiceValue(side, "Option") === "mixed") {
      void refreshMixedPreview(side, mixedLossCount(side));
    }
  }

  async function refreshMixedPreview(side, lossCount) {
    const pending = state.engine.pendingCombat;
    if (!pending || pending.stage !== "options") return;
    const combatId = pending.combatId;
    state.combatChoice.mixedLoading[side] = true;
    state.combatChoice.mixedPreview[side] = null;
    renderCombatChoice();
    try {
      const params = new URLSearchParams({
        combat: combatId,
        side,
        loss: String(Math.max(0, Number(lossCount) || 0)),
      });
      const units = mixedLossUnitIds(side);
      if (units.length) params.set("units", units.join(","));
      const preview = await fetchEngineJson(`/combat-choice-preview?${params.toString()}`);
      if (state.engine.pendingCombat?.combatId !== combatId
        || combatChoiceValue(side, "Option") !== "mixed") return;
      state.combatChoice.mixedPreview[side] = preview;
      const destinations = state.combatChoice.unitRetreats?.[side] || {};
      for (const [unitId, hexId] of Object.entries(destinations)) {
        const paths = preview.unitRetreats?.[unitId] || [];
        if (!paths.some(path => path.hex === hexId)) delete destinations[unitId];
      }
      updateRetreatPickSide(pending);
    } catch (error) {
      if (state.engine.pendingCombat?.combatId === combatId) {
        log(`混合战果预览失败：${error.message}`);
      }
    } finally {
      if (state.engine.pendingCombat?.combatId === combatId) {
        state.combatChoice.mixedLoading[side] = false;
        renderCombatChoice();
      }
    }
  }

  function perUnitRetreatComplete(pending, side) {
    if (combatChoiceValue(side, "Option") === "mixed") {
      const preview = state.combatChoice.mixedPreview?.[side];
      if (!preview || state.combatChoice.mixedLoading?.[side]) return false;
      if (preview.retreatDistance <= 0) return true;
    }
    const options = perUnitRetreatOptions(pending, side);
    if (!options) return Boolean(combatChoiceValue(side, "RetreatTo"));
    const ids = Object.keys(options);
    return ids.every(unitId => {
      if (!options[unitId]?.length) return true;
      const destination = retreatDestination(side, unitId);
      return Boolean(destination && options[unitId]?.some(path => path.hex === destination));
    });
  }

  function chooseOptions(pending, side) {
    return side === "attacker" ? pending.attackerOptions : pending.defenderOptions;
  }

  function chooseCanLoss(pending, side) {
    if (combatChoiceValue(side, "Option") === "mixed") {
      return Boolean(state.combatChoice.mixedPreview?.[side]?.canLoss);
    }
    return side === "attacker" ? pending.attackerCanLoss : pending.defenderCanLoss;
  }

  function combatChoiceValue(side, field) {
    return state.combatChoice[`${side}${field}`];
  }

  function setCombatChoiceValue(side, field, value) {
    state.combatChoice[`${side}${field}`] = value;
  }

  function canSubmitCombatChoice(pending = state.engine.pendingCombat) {
    if (!pending || pending.stage !== "options") return true;
    for (const side of ["attacker", "defender"]) {
      if (chooseOptions(pending, side) <= 0) continue;
      const option = combatChoiceValue(side, "Option");
      if (!option) return false;
      if (option === "mixed" || option === "retreat") {
        if (!perUnitRetreatComplete(pending, side)) return false;
      }
    }
    return true;
  }

  function updateRetreatPickSide(pending) {
    state.retreatPickSide = null;
    if (!pending || pending.stage !== "options" || state.autoRetreat) return;
    for (const side of ["attacker", "defender"]) {
      if (chooseOptions(pending, side) <= 0) continue;
      const option = combatChoiceValue(side, "Option");
      if (option !== "retreat" && option !== "mixed") continue;
      if (option === "mixed") {
        const preview = state.combatChoice.mixedPreview?.[side];
        if (!preview || preview.retreatDistance <= 0) continue;
      }
      if (!chooseRetreats(pending, side).length) continue;
      const options = perUnitRetreatOptions(pending, side);
      if (!options) {
        if (combatChoiceValue(side, "RetreatTo")) continue;
        state.retreatPickSide = side;
        state.combatChoice.retreatPick = { side, unitId: null };
        return;
      }
      const missing = Object.keys(options).find(unitId =>
        (options[unitId]?.length ?? 0) > 0 && !retreatDestination(side, unitId));
      if (!missing) continue;
      state.retreatPickSide = side;
      state.combatChoice.retreatPick = { side, unitId: missing };
      return;
    }
    state.combatChoice.retreatPick = null;
  }

  function applyAutoRetreatChoice(pending) {
    for (const side of ["attacker", "defender"]) {
      if (chooseOptions(pending, side) <= 0) continue;
      const retreats = chooseRetreats(pending, side);
      if (retreats.length) {
        setCombatChoiceValue(side, "Option", "retreat");
        const options = perUnitRetreatOptions(pending, side);
        if (options) {
          for (const [unitId, paths] of Object.entries(options)) {
            if (paths.length) setRetreatDestination(side, unitId, paths[0].hex);
          }
        } else {
          setCombatChoiceValue(side, "RetreatTo", retreats[0].hex);
        }
      } else if (chooseCanLoss(pending, side)) {
        setCombatChoiceValue(side, "Option", "loss");
        setCombatChoiceValue(side, "RetreatTo", null);
      }
    }
    state.retreatPickSide = null;
  }

  function resetCombatChoice(pending) {
    state.combatChoice = createCombatChoiceState();
    state.combatChoice.combatId = pending?.combatId || null;
    if (!pending || pending.stage !== "options") return;
    for (const side of ["attacker", "defender"]) {
      if (chooseOptions(pending, side) <= 0) continue;
      setCombatChoiceValue(side, "Option", chooseCanLoss(pending, side) ? "loss" : "retreat");
    }
    if (state.autoRetreat) applyAutoRetreatChoice(pending);
    else updateRetreatPickSide(pending);
  }

  function handleCombatOptionChange(pending, side, option) {
    setCombatChoiceValue(side, "Option", option);
    if (option === "mixed") {
      state.combatChoice.unitRetreats[side] = {};
      state.combatChoice.mixedLossCount[side] = 1;
      void refreshMixedPreview(side, 1);
    } else if (option !== "retreat") {
      setCombatChoiceValue(side, "RetreatTo", null);
      state.combatChoice.unitRetreats[side] = {};
    } else {
      const retreats = chooseRetreats(pending, side);
      const options = perUnitRetreatOptions(pending, side);
      if (options) {
        for (const [unitId, paths] of Object.entries(options)) {
          const current = retreatDestination(side, unitId);
          const valid = paths.some(path => path.hex === current);
          if (state.autoRetreat) setRetreatDestination(side, unitId, paths[0]?.hex || null);
          else if (!valid) setRetreatDestination(side, unitId, null);
        }
      } else {
        const current = combatChoiceValue(side, "RetreatTo");
        const valid = retreats.some(path => path.hex === current);
        if (state.autoRetreat) setCombatChoiceValue(side, "RetreatTo", retreats[0]?.hex || null);
        else if (!valid) setCombatChoiceValue(side, "RetreatTo", null);
      }
    }
    updateRetreatPickSide(pending);
    renderCombatChoice();
  }

  function tryPickRetreatHex(hexId) {
    const pending = state.engine.pendingCombat;
    if (!pending) return false;
    if (pending.stage !== "options") {
      log("当前待处理的是推进选择，请在右侧栏确认或取消推进。");
      return true;
    }
    if (state.autoRetreat) {
      log("“自动撤退”已开启；取消勾选后可点击地图选择方向。");
      return true;
    }
    const pick = state.combatChoice.retreatPick;
    const side = pick?.side || state.retreatPickSide;
    if (!side) {
      log("当前没有待选择的撤退方向。");
      return true;
    }
    const options = perUnitRetreatOptions(pending, side);
    const retreats = options && pick?.unitId
      ? (options[pick.unitId] || [])
      : chooseRetreats(pending, side);
    const path = retreats.find(candidate => candidate.hex === hexId);
    if (!path) {
      log(`${hexId} 不是合法的${side === "attacker" ? "攻方" : "守方"}撤退目的地。`);
      return true;
    }
    if (options && pick?.unitId) {
      setRetreatDestination(side, pick.unitId, path.hex);
      // A map click is the fast path for a stack retreating together: apply
      // the chosen hex to every other unit that can also use it, then let the
      // per-unit selectors override individual directions.
      for (const [unitId, paths] of Object.entries(options)) {
        if (unitId === pick.unitId) continue;
        if (!paths.some(candidate => candidate.hex === path.hex)) continue;
        if (retreatDestination(side, unitId)) continue;
        setRetreatDestination(side, unitId, path.hex);
      }
    } else {
      setCombatChoiceValue(side, "RetreatTo", path.hex);
    }
    updateRetreatPickSide(pending);
    renderCombatChoice();
    log(`${side === "attacker" ? "攻方" : "守方"}撤退方向：${path.path.join(" → ")}`);
    return true;
  }

  function buildCombatChoiceGroup(pending, sideLabel, points, canLoss, retreats, key) {
    const group = document.createElement("div");
    group.className = "choice-group";
    if (state.retreatPickSide === key) group.classList.add("pick-active");
    const title = document.createElement("strong");
    title.textContent = `${sideLabel}：可选战果 ${points}`;
    group.appendChild(title);

    const option = document.createElement("select");
    option.id = `${key}Option`;
    if (canLoss) {
      const loss = document.createElement("option");
      loss.value = "loss";
      loss.textContent = `承担 ${points} 步损失`;
      option.appendChild(loss);
    }
    if (retreats.length) {
      const retreat = document.createElement("option");
      retreat.value = "retreat";
      retreat.textContent = `撤退 ${points} 格`;
      option.appendChild(retreat);
      if (points >= 2 && canLoss) {
        const mixed = document.createElement("option");
        mixed.value = "mixed";
        mixed.textContent = `混合：损失 + 撤退 ${points}`;
        option.appendChild(mixed);
      }
    }
    const selectedOption = combatChoiceValue(key, "Option");
    if (selectedOption) option.value = selectedOption;
    else if (!canLoss && retreats.length) option.value = "retreat";
    option.addEventListener("change", () => handleCombatOptionChange(pending, key, option.value));
    group.appendChild(wrapChoiceLabel("选择", option));

    const mixed = option.value === "mixed";
    const mixedPreview = state.combatChoice.mixedPreview?.[key] || null;
    const mixedLoading = Boolean(state.combatChoice.mixedLoading?.[key]);
    if (mixed) {
      if (mixedLoading) {
        const status = document.createElement("div");
        status.className = "hint";
        status.textContent = "正在计算混合战果的合法撤退方向…";
        group.appendChild(status);
      } else if (mixedPreview) {
        const row = document.createElement("label");
        row.className = "choice-check mixed-loss-row";
        const text = document.createElement("span");
        text.textContent = `损失步数（0-${mixedPreview.maxLoss}），剩余 ${mixedPreview.retreatDistance} 点作为撤退距离`;
        const input = document.createElement("input");
        input.id = `${key}LossCount`;
        input.type = "number";
        input.min = "1";
        input.max = String(Math.max(1, mixedPreview.maxLoss));
        input.step = "1";
        input.value = String(clamp(mixedLossCount(key), 1, Math.max(1, mixedPreview.maxLoss)));
        input.addEventListener("change", () => {
          const next = clamp(Math.round(Number(input.value) || 1), 1, Math.max(1, mixedPreview.maxLoss));
          state.combatChoice.mixedLossCount[key] = next;
          state.combatChoice.unitRetreats[key] = {};
          void refreshMixedPreview(key, next);
        });
        row.append(text, input);
        group.appendChild(row);
        if (mixedPreview.retreatDistance > 0) {
          const status = document.createElement("div");
          status.className = "hint";
          status.textContent = state.autoRetreat
            ? "自动撤退：每个单位使用首个合法方向。"
            : "先选择优先承担损失的单位，再为幸存单位选择撤退方向。";
          group.appendChild(status);
        }
      }
    }

    if (option.value === "loss" || mixed) {
      const unitIds = key === "attacker" ? pending.attackerUnitIds : pending.defenderUnitIds;
      const priority = new Set(mixedLossUnitIds(key));
      const lossList = document.createElement("div");
      lossList.className = "loss-priority-list";
      const caption = document.createElement("div");
      caption.className = "hint";
      caption.textContent = "优先损失单位（可选，引擎会优先从勾选单位扣除步数）：";
      lossList.appendChild(caption);
      for (const unitId of unitIds) {
        const engineUnit = state.engine.unitsById.get(unitId);
        if (!engineUnit) continue;
        const remaining = mixedPreview?.stepCapacity?.[unitId]
          ?? Math.max(0, Number(engineUnit.steps || 0) - Number(engineUnit.stepLosses || 0));
        if (remaining <= 0) continue;
        const label = document.createElement("label");
        label.className = "choice-check loss-priority-item";
        const input = document.createElement("input");
        input.type = "checkbox";
        input.checked = priority.has(unitId);
        input.addEventListener("change", () => toggleMixedLossUnit(key, unitId, input.checked));
        const text = document.createElement("span");
        text.textContent = `${engineUnit.name || unitId} · ${remaining} 步 · ${engineUnit.hex || "?"}`;
        label.append(input, text);
        lossList.appendChild(label);
      }
      group.appendChild(lossList);
    }

    const retreatDistance = mixed ? (mixedPreview?.retreatDistance ?? 0) : points;
    if ((option.value === "retreat" || mixed) && retreatDistance > 0) {
      const status = document.createElement("div");
      status.className = "hint";
      if (option.value !== "retreat" && !mixed) {
        status.textContent = "选择“撤退”后，点击地图紫色格选择方向。";
      } else {
        status.textContent = state.autoRetreat
          ? "自动撤退：每个单位使用首个合法方向。"
          : "逐单位选择方向；也可点击地图紫色格，或用每行的“地图选点”。";
      }
      group.appendChild(status);

      const options = perUnitRetreatOptions(pending, key);
      if (options) {
        const list = document.createElement("div");
        list.className = "retreat-unit-list";
        for (const [unitId, paths] of Object.entries(options)) {
          const row = document.createElement("div");
          row.className = "retreat-unit-row";
          const engineUnit = state.engine.unitsById.get(unitId);
          const label = document.createElement("span");
          label.className = "retreat-unit-name";
          label.textContent = `${engineUnit?.name || unitId} · ${engineUnit?.hex || "?"}`;
          const select = document.createElement("select");
          select.disabled = state.autoRetreat || paths.length === 0;
          const empty = document.createElement("option");
          empty.value = "";
          empty.textContent = paths.length ? "选择撤退格…" : "无合法撤退格";
          select.appendChild(empty);
          for (const path of paths) {
            const choice = document.createElement("option");
            choice.value = path.hex;
            choice.textContent = path.hex;
            select.appendChild(choice);
          }
          select.value = retreatDestination(key, unitId) || "";
          select.addEventListener("change", () => {
            setRetreatDestination(key, unitId, select.value || null);
            state.combatChoice.retreatPick = select.value ? null : { side: key, unitId };
            updateRetreatPickSide(pending);
            renderCombatChoice();
          });
          const locate = document.createElement("button");
          locate.type = "button";
          locate.className = "mini-button";
          locate.textContent = "地图选点";
          locate.disabled = state.autoRetreat || paths.length === 0;
          locate.addEventListener("click", () => {
            state.retreatPickSide = key;
            state.combatChoice.retreatPick = { side: key, unitId };
            renderCombatChoice();
          });
          row.append(label, select, locate);
          list.appendChild(row);
        }
        group.appendChild(list);
      }
    }
    return group;
  }

  function buildAdvanceList(pending) {
    const group = document.createElement("div");
    group.className = "choice-group";
    const title = document.createElement("div");
    title.className = "choice-title";
    title.textContent = `推进到 ${pending.defenderHex}：选择要进入该格的攻方单位`;
    group.appendChild(title);

    const eligible = pending.advanceEligibleUnitIds || [];
    if (!eligible.length) {
      const empty = document.createElement("div");
      empty.className = "hint";
      empty.textContent = "没有可推进的单位。";
      group.appendChild(empty);
      return group;
    }

    const selected = new Set(state.combatChoice.advanceUnitIds || []);
    const list = document.createElement("div");
    list.className = "advance-list";
    for (const unitId of eligible) {
      const unit = state.engine.unitsById.get(unitId);
      const label = document.createElement("label");
      label.className = "choice-check advance-item";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.dataset.unitId = unitId;
      input.checked = selected.has(unitId);
      input.addEventListener("change", () => {
        const next = new Set(state.combatChoice.advanceUnitIds || []);
        if (input.checked) next.add(unitId);
        else next.delete(unitId);
        state.combatChoice.advanceUnitIds = [...next];
        state.combatChoice.advance = next.size > 0;
      });
      const text = document.createElement("span");
      const engineUnit = unit || {};
      text.textContent = `${engineUnit.name || unitId} · ${engineUnit.hex || "?"} · `
        + `${Number(engineUnit.stackPoints || 0)}RE · AR ${effectiveActionRating(engineUnit)}`;
      label.append(input, text);
      list.appendChild(label);
    }
    group.appendChild(list);

    const actions = document.createElement("div");
    actions.className = "hint";
    const all = document.createElement("button");
    all.type = "button";
    all.className = "mini-button";
    all.textContent = "全选";
    all.addEventListener("click", () => {
      state.combatChoice.advanceUnitIds = [...eligible];
      state.combatChoice.advance = true;
      renderCombatChoice();
    });
    const none = document.createElement("button");
    none.type = "button";
    none.className = "mini-button";
    none.textContent = "不推进";
    none.addEventListener("click", () => {
      state.combatChoice.advanceUnitIds = [];
      state.combatChoice.advance = false;
      renderCombatChoice();
    });
    actions.append(all, none);
    group.appendChild(actions);

    const limitHint = document.createElement("div");
    limitHint.className = "hint";
    limitHint.textContent = "推进单位合计不得超过该格堆叠上限；选中的单位会获得本阶段已移动标记。";
    group.appendChild(limitHint);
    return group;
  }

  function renderCombatChoice() {
    const panel = document.getElementById("combatChoicePanel");
    const summary = document.getElementById("combatChoiceSummary");
    const body = document.getElementById("combatChoiceBody");
    if (!panel || !summary || !body) return;
    clearRetreatHighlights();
    const pending = state.engine.pendingCombat;
    if (!pending) {
      panel.classList.add("hidden");
      body.innerHTML = "";
      summary.textContent = "";
      state.combatChoice = createCombatChoiceState();
      state.retreatPickSide = null;
      return;
    }

    if (state.combatChoice.combatId !== pending.combatId) resetCombatChoice(pending);
    panel.classList.remove("hidden");
    const stageLabel = pending.stage === "advance" ? "推进" : "战果";
    summary.textContent = `${pending.combatId} · ${pending.rawResult || "—"} · ${pending.defenderHex} · 阶段：${stageLabel} · 强制损失已结算`;
    body.innerHTML = "";

    if (pending.stage === "options") {
      if (pending.attackerOptions > 0) {
        body.appendChild(buildCombatChoiceGroup(
          pending,
          "攻方",
          pending.attackerOptions,
          pending.attackerCanLoss,
          pending.attackerRetreats || [],
          "attacker",
        ));
      }
      if (pending.defenderOptions > 0) {
        body.appendChild(buildCombatChoiceGroup(
          pending,
          "守方",
          pending.defenderOptions,
          pending.defenderCanLoss,
          pending.defenderRetreats || [],
          "defender",
        ));
      }
      if (pending.advanceAvailable) {
        const hint = document.createElement("div");
        hint.className = "hint";
        hint.textContent = "守方格清空后，下一步可选择具体推进单位。";
        body.appendChild(hint);
      }
    } else {
      body.appendChild(buildAdvanceList(pending));
    }

    for (const side of ["attacker", "defender"]) {
      if (chooseOptions(pending, side) <= 0) continue;
      const option = combatChoiceValue(side, "Option");
      if (option !== "retreat" && option !== "mixed") continue;
      if (option === "mixed") {
        const preview = state.combatChoice.mixedPreview?.[side];
        if (!preview || preview.retreatDistance <= 0) continue;
      }
      const options = perUnitRetreatOptions(pending, side);
      const active = state.combatChoice.retreatPick;
      const unitId = active?.side === side ? active.unitId : null;
      const paths = options
        ? (unitId ? (options[unitId] || []) : Object.values(options).flat())
        : chooseRetreats(pending, side);
      for (const path of paths) {
        const polygon = polygonForHexId(path.hex);
        if (!polygon) continue;
        polygon.classList.add("retreat-target");
        if (active?.side === side) polygon.classList.add("active");
      }
    }
    const confirm = document.getElementById("confirmCombatChoice");
    if (confirm) {
      confirm.disabled = !canSubmitCombatChoice(pending);
      if (pending.stage === "advance") {
        const count = (state.combatChoice.advanceUnitIds || []).length;
        confirm.textContent = count ? `确认推进（${count} 个单位）` : "不推进，结束战斗";
      } else {
        confirm.textContent = "确认战果";
      }
    }
    updateEngineStatus();
  }

  function effectiveActionRating(engineUnit) {
    return Number(engineUnit?.actionRating || 0) - (engineUnit?.disrupted ? 1 : 0);
  }

  function isEngineCombatUnit(engineUnit) {
    return Boolean(engineUnit)
      && engineUnit.type !== "headquarters"
      && engineUnit.type !== "formation"
      && engineUnit.type !== "aircraft";
  }

  function isEngineAircraft(engineUnit) {
    return engineUnit?.type === "aircraft";
  }

  function clearAttackPrepHighlight() {
    gridSvg.querySelectorAll("polygon.attack-target").forEach(path => path.classList.remove("attack-target"));
  }

  function sortLeadCandidates(unitIds) {
    return [...unitIds].sort((leftId, rightId) => {
      const left = state.engine.unitsById.get(leftId);
      const right = state.engine.unitsById.get(rightId);
      return effectiveActionRating(right) - effectiveActionRating(left)
        || String(leftId).localeCompare(String(rightId));
    });
  }

  function openAttackPrep(kind, defenderHex) {
    if (!state.engine.connected) return;
    if (state.engine.pendingCombat) {
      log("先处理右侧栏中的待选战果，再发起新的进攻。");
      return;
    }
    if (kind === "overrun" && !state.reach.overrunTargets.has(defenderHex)) {
      log(`${defenderHex} 不可突袭（MA 不足、距离过远或地形限制）。`);
      return;
    }

    const side = state.engine.side;
    const requestedIds = kind === "regular" ? [...state.attackSet] : selectionUnitIds();
    const attackerIds = requestedIds
      .map(unitId => String(unitId))
      .filter(unitId => {
        const engineUnit = state.engine.unitsById.get(unitId);
        const eligible = kind === "overrun"
          ? engineCanOverrunNow(engineUnit)
          : engineCanGroundAttackNow(engineUnit);
        return eligible
          && engineUnit.side === side
          && Number(engineUnit.attack) > 0;
      });
    if (!attackerIds.length) {
      log(kind === "regular"
        ? "先按住 Shift 选择可参战的进攻单位，再右键敌方堆叠。"
        : "先选择可参战的突袭单位。");
      return;
    }
    if (attackerIds.length < requestedIds.length) {
      log(`战斗准备：已忽略 ${requestedIds.length - attackerIds.length} 个不能参战的单位。`);
    }

    const defenderIds = [...state.engine.unitsById.values()]
      .filter(unit => unit.hex === defenderHex && unit.side !== side && isEngineCombatUnit(unit))
      .map(unit => String(unit.id));
    const emptyHexAllowed = kind === "regular"
      && Boolean(state.engine.titleRules?.optionalRules?.attackEmptyHex);
    if (!defenderIds.length && !emptyHexAllowed) {
      log(`${defenderHex} 没有可参战的敌方战斗单位。`);
      return;
    }

    state.attackPrep = {
      kind,
      defenderHex,
      attackerUnitIds: attackerIds,
      defenderUnitIds: defenderIds,
      attackerLeadId: sortLeadCandidates(attackerIds)[0],
      defenderLeadId: sortLeadCandidates(defenderIds)[0] || null,
      defenderRefusesSupply: false,
    };
    state.combatSupplyQuote = null;
    state.combatSupplyAllocations = { attacker: new Map(), defender: new Map() };
    renderAttackPrep();
    renderDumps(state.dumps);
    void refreshCombatSupplyQuote(state.attackPrep);
  }

  async function refreshCombatSupplyQuote(prep) {
    if (!prep || !state.engine.connected) return;
    const requestToken = ++state.combatSupplyRequest;
    try {
      const result = await fetchEngineJson(
        `/combat-supply?attackers=${encodeURIComponent(prep.attackerUnitIds.join(","))}&defender=${encodeURIComponent(prep.defenderHex)}`,
      );
      if (requestToken !== state.combatSupplyRequest || state.attackPrep !== prep) return;
      state.combatSupplyQuote = result;
      state.combatSupplyAllocations = {
        attacker: autoCombatSupplyAllocation(result.attacker),
        defender: autoCombatSupplyAllocation(result.defender),
      };
      renderAttackPrep();
      renderDumps(state.dumps);
    } catch (error) {
      if (requestToken === state.combatSupplyRequest) {
        state.combatSupplyQuote = { error: error.message };
        renderAttackPrep();
      }
    }
  }

  function combatSupplyText(side, data) {
    if (!data) return "计算中…";
    if (data.error) return `读取失败：${data.error}`;
    const label = side === "attacker" ? "攻方" : "守方";
    const info = data[side];
    if (!info?.quote?.enabled) {
      return `${label}：无 SP 规则（旧版行为）`;
    }
    if (!info.quote.available) {
      return `${label}：需 ${info.costT}T 战斗补给，范围内仅 ${info.quote.availableT ?? 0}T${side === "attacker" ? "（不可进攻）" : "（半战斗值防守）"}`;
    }
    const options = info.quote.options || [];
    const source = options.length
      ? `${options.slice(0, 2).map(option => `${option.hex}${option.via === "hq" ? "（HQ）" : ""}`).join("+")}${options.length > 2 ? ` 等 ${options.length} 堆` : ""}，共 ${info.quote.availableT}T`
      : "无需消耗";
    return `${label}：${info.costT}T 战斗补给 · ${source}`;
  }

  function autoCombatSupplyAllocation(info) {
    const allocation = new Map();
    if (!info?.quote?.enabled || info.costT <= 0 || !info.quote.available) return allocation;
    let remaining = info.costT;
    for (const option of info.quote.options || []) {
      if (remaining <= 0) break;
      const take = Math.min(Number(option.t) || 0, remaining);
      if (take <= 0) continue;
      allocation.set(String(option.dumpId), take);
      remaining -= take;
    }
    return allocation;
  }

  function allocationTotal(side) {
    return [...state.combatSupplyAllocations[side].values()]
      .reduce((sum, value) => sum + (Number(value) || 0), 0);
  }

  function combatSupplyAllocationPayload(side) {
    if (side === "defender" && state.attackPrep?.defenderRefusesSupply) return undefined;
    const info = state.combatSupplyQuote?.[side];
    if (!info?.quote?.enabled || info.costT <= 0) return undefined;
    const allocation = state.combatSupplyAllocations[side];
    if (allocationTotal(side) !== info.costT) return undefined;
    return [...allocation.entries()]
      .filter(([, t]) => t > 0)
      .map(([dumpId, t]) => ({ dumpId, t }));
  }

  function attackSupplyReady() {
    const quote = state.combatSupplyQuote;
    if (!quote || quote.error) return false;
    for (const side of ["attacker", "defender"]) {
      if (side === "defender" && state.attackPrep?.defenderRefusesSupply) continue;
      const info = quote[side];
      if (!info?.quote?.enabled || info.costT <= 0) continue;
      if (!info.quote.available) {
        if (side === "attacker") return false;
        continue;
      }
      if (allocationTotal(side) !== info.costT) return false;
    }
    return true;
  }

  function updateAllocationSummary(side) {
    const info = state.combatSupplyQuote?.[side];
    const totalElement = document.getElementById(`combatSupplyTotal_${side}`);
    if (info && totalElement) {
      const total = allocationTotal(side);
      totalElement.textContent = `已分配 ${total}T / 需 ${info.costT}T`;
      totalElement.classList.toggle("bad", total !== info.costT);
    }
    syncCombatAllocationInputs(side);
    const confirm = document.getElementById("confirmAttackPrep");
    if (confirm) confirm.disabled = !attackSupplyReady();
    renderDumps(state.dumps);
  }

  function syncCombatAllocationInputs(side) {
    document
      .querySelectorAll(`#attackPrepBody input[data-side="${side}"]`)
      .forEach(input => {
        const amount = combatAllocationAmount(side, input.dataset.dumpId);
        if (document.activeElement !== input) input.value = String(amount);
      });
  }

  function dumpAllocationContext() {
    if (!state.dumpAlloc) return null;
    const dump = state.dumps.find(candidate => String(candidate.id) === String(state.dumpAlloc.dumpId));
    if (!dump) return null;
    const allocation = combatAllocationForDump(dump);
    if (!allocation || allocation.role !== state.dumpAlloc.role) return null;
    return { dump, ...allocation };
  }

  function closeDumpAllocationPopover() {
    state.dumpAlloc = null;
    const popover = document.getElementById("dumpAllocPopover");
    if (!popover) return;
    popover.classList.add("hidden");
    popover.replaceChildren();
  }

  function refreshDumpAllocationPopover() {
    const popover = document.getElementById("dumpAllocPopover");
    if (!popover) return;
    const context = dumpAllocationContext();
    if (!context) {
      closeDumpAllocationPopover();
      return;
    }
    const { dump, role, info, option } = context;
    const amount = combatAllocationAmount(role, dump.id);
    const input = popover.querySelector("#dumpAllocInput");
    if (input) {
      input.max = String(option.t);
      if (document.activeElement !== input) input.value = String(amount);
    }
    const available = popover.querySelector("#dumpAllocAvailable");
    if (available) available.textContent = `可用 ${option.t}T · 已选 ${amount}T · ${role === "attacker" ? "攻方" : "守方"}`;
    const total = popover.querySelector("#dumpAllocTotal");
    if (total) {
      const used = allocationTotal(role);
      total.textContent = `战斗补给合计 ${used}T / 需 ${info.costT}T`;
      total.classList.toggle("bad", used !== info.costT);
    }
  }

  function openDumpAllocationPopover(dump, role, clientX, clientY) {
    const popover = document.getElementById("dumpAllocPopover");
    const info = state.combatSupplyQuote?.[role];
    const option = (info?.quote?.options || [])
      .find(candidate => String(candidate.dumpId) === String(dump.id));
    if (!popover || !info || !option) return;
    state.dumpAlloc = { dumpId: String(dump.id), role };

    popover.replaceChildren();
    const title = document.createElement("h3");
    title.id = "dumpAllocTitle";
    title.textContent = `${dump.hex} · ${dump.name || "SP 堆"}`;
    popover.appendChild(title);

    const available = document.createElement("div");
    available.id = "dumpAllocAvailable";
    available.className = "hint";
    popover.appendChild(available);

    const label = document.createElement("label");
    const labelText = document.createElement("span");
    labelText.textContent = "本堆消耗（T）";
    const input = document.createElement("input");
    input.id = "dumpAllocInput";
    input.type = "number";
    input.min = "0";
    input.max = String(option.t);
    input.step = "1";
    input.value = String(combatAllocationAmount(role, dump.id));
    input.addEventListener("input", () => {
      const value = setCombatAllocation(role, dump.id, input.value, option.t);
      input.value = String(value);
      updateAllocationSummary(role);
    });
    label.appendChild(labelText);
    label.appendChild(input);
    popover.appendChild(label);

    const total = document.createElement("div");
    total.id = "dumpAllocTotal";
    total.className = "combat-supply-total";
    popover.appendChild(total);

    const buttons = document.createElement("div");
    buttons.className = "buttons";
    const plus = document.createElement("button");
    plus.type = "button";
    plus.textContent = "+1T";
    plus.addEventListener("click", () => {
      setCombatAllocation(role, dump.id, combatAllocationAmount(role, dump.id) + 1, option.t);
      updateAllocationSummary(role);
    });
    const minus = document.createElement("button");
    minus.type = "button";
    minus.textContent = "-1T";
    minus.addEventListener("click", () => {
      setCombatAllocation(role, dump.id, combatAllocationAmount(role, dump.id) - 1, option.t);
      updateAllocationSummary(role);
    });
    const fillGap = document.createElement("button");
    fillGap.type = "button";
    fillGap.textContent = "补足差额";
    fillGap.addEventListener("click", () => {
      const current = combatAllocationAmount(role, dump.id);
      const gap = Math.max(0, info.costT - (allocationTotal(role) - current));
      setCombatAllocation(role, dump.id, Math.min(option.t, gap), option.t);
      updateAllocationSummary(role);
    });
    const fillDump = document.createElement("button");
    fillDump.type = "button";
    fillDump.textContent = "用满本堆";
    fillDump.addEventListener("click", () => {
      setCombatAllocation(role, dump.id, option.t, option.t);
      updateAllocationSummary(role);
    });
    const clear = document.createElement("button");
    clear.type = "button";
    clear.textContent = "清零";
    clear.addEventListener("click", () => {
      setCombatAllocation(role, dump.id, 0, option.t);
      updateAllocationSummary(role);
    });
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "关闭";
    close.addEventListener("click", closeDumpAllocationPopover);
    buttons.append(plus, minus, fillGap, fillDump, clear, close);
    popover.appendChild(buttons);

    popover.classList.remove("hidden");
    const width = popover.offsetWidth || 250;
    const height = popover.offsetHeight || 150;
    popover.style.left = `${Math.max(8, Math.min((clientX || 20) + 18, window.innerWidth - width - 8))}px`;
    popover.style.top = `${Math.max(8, Math.min((clientY || 20) - 24, window.innerHeight - height - 8))}px`;
    updateAllocationSummary(role);
    refreshDumpAllocationPopover();
  }

  function buildCombatSupplyAllocator(side, labelText) {
    const info = state.combatSupplyQuote?.[side];
    const group = document.createElement("div");
    group.className = "combat-supply-alloc";
    const title = document.createElement("h4");
    title.textContent = `${labelText} · 所需 ${info.costT}T`;
    group.appendChild(title);
    if (!info.quote.enabled) {
      const note = document.createElement("div");
      note.className = "hint";
      note.textContent = "无 SP 规则（旧版行为）";
      group.appendChild(note);
      return group;
    }
    if (info.costT <= 0) {
      const note = document.createElement("div");
      note.className = "hint";
      note.textContent = "无需消耗。";
      group.appendChild(note);
      return group;
    }
    if (!info.quote.available) {
      const note = document.createElement("div");
      note.className = "hint bad";
      note.textContent = `范围内仅 ${info.quote.availableT || 0}T，无法支付。`;
      group.appendChild(note);
      return group;
    }
    const mapHint = document.createElement("div");
    mapHint.className = "hint";
    mapHint.textContent = "地图上金色高亮的 SP 堆可直接点击分配。";
    group.appendChild(mapHint);

    const allocation = state.combatSupplyAllocations[side];
    for (const option of info.quote.options || []) {
      const row = document.createElement("label");
      row.className = "combat-supply-row";
      const name = document.createElement("span");
      name.textContent = `${option.hex} · ${option.via === "hq" ? "HQ 投递" : "直接拖取"} · 可用 ${option.t}T`;
      const input = document.createElement("input");
      input.type = "number";
      input.min = "0";
      input.max = String(option.t);
      input.step = "1";
      input.value = String(allocation.get(String(option.dumpId)) ?? 0);
      input.dataset.dumpId = String(option.dumpId);
      input.dataset.side = side;
      input.addEventListener("input", () => {
        const raw = Number(input.value);
        const value = Number.isFinite(raw) ? Math.max(0, Math.min(option.t, Math.trunc(raw))) : 0;
        input.value = String(value);
        if (value > 0) allocation.set(String(option.dumpId), value);
        else allocation.delete(String(option.dumpId));
        updateAllocationSummary(side);
      });
      row.appendChild(name);
      row.appendChild(input);
      group.appendChild(row);
    }

    const total = document.createElement("div");
    total.id = `combatSupplyTotal_${side}`;
    total.className = "combat-supply-total";
    total.textContent = `已分配 ${allocationTotal(side)}T / 需 ${info.costT}T`;
    total.classList.toggle("bad", allocationTotal(side) !== info.costT);
    group.appendChild(total);

    const buttons = document.createElement("div");
    buttons.className = "buttons";
    const auto = document.createElement("button");
    auto.type = "button";
    auto.textContent = "自动分配";
    auto.addEventListener("click", () => {
      state.combatSupplyAllocations[side] = autoCombatSupplyAllocation(info);
      renderAttackPrep();
    });
    buttons.appendChild(auto);
    group.appendChild(buttons);
    return group;
  }

  function buildLeadSelect(labelText, unitIds, selectedId, key) {
    const group = document.createElement("div");
    group.className = "choice-group";
    const title = document.createElement("strong");
    title.textContent = labelText;
    group.appendChild(title);

    const select = document.createElement("select");
    select.id = key;
    for (const unitId of unitIds) {
      const engineUnit = state.engine.unitsById.get(String(unitId));
      if (!engineUnit) continue;
      const option = document.createElement("option");
      option.value = String(unitId);
      option.textContent = `${engineUnit.name || unitId} · AR ${effectiveActionRating(engineUnit)}${engineUnit.disrupted ? "（扰乱 -1）" : ""}`;
      option.selected = String(unitId) === String(selectedId);
      select.appendChild(option);
    }
    select.addEventListener("change", () => {
      if (!state.attackPrep) return;
      if (key === "attackerLead") state.attackPrep.attackerLeadId = select.value;
      else state.attackPrep.defenderLeadId = select.value;
    });
    group.appendChild(select);

    const note = document.createElement("div");
    note.className = "hint";
    note.textContent = "该单位提供 AR（素质），影响奇袭检定与战斗 DRM。";
    group.appendChild(note);
    return group;
  }

  function renderAttackPrep() {
    const panel = document.getElementById("attackPrepPanel");
    const summary = document.getElementById("attackPrepSummary");
    const body = document.getElementById("attackPrepBody");
    if (!panel || !summary || !body) return;
    clearAttackPrepHighlight();
    const prep = state.attackPrep;
    if (!prep || state.engine.pendingCombat) {
      closeDumpAllocationPopover();
      panel.classList.add("hidden");
      summary.textContent = "";
      const supplySummary = document.getElementById("attackSupplySummary");
      if (supplySummary) supplySummary.textContent = "";
      body.innerHTML = "";
      return;
    }

    panel.classList.remove("hidden");
    const refuses = document.getElementById("defenderRefusesSupply");
    if (refuses) refuses.checked = Boolean(prep.defenderRefusesSupply);
    summary.textContent = prep.defenderUnitIds.length
      ? `${prep.kind === "overrun" ? "突袭" : "即时战斗"} → ${prep.defenderHex} · 攻方 ${prep.attackerUnitIds.length} 个单位 · 守方 ${prep.defenderUnitIds.length} 个单位`
      : `攻击空格（OCS 21.8）→ ${prep.defenderHex} · 攻方 ${prep.attackerUnitIds.length} 个单位 · 无需掷骰，付补给后直接推进`;
    const supplySummary = document.getElementById("attackSupplySummary");
    if (supplySummary) {
      const quote = state.combatSupplyQuote;
      supplySummary.textContent = quote
        ? prep.defenderUnitIds.length
          ? `${combatSupplyText("attacker", quote)} · ${prep.defenderRefusesSupply ? "守方：主动放弃战斗补给（防守值减半）" : combatSupplyText("defender", quote)}`
          : `${combatSupplyText("attacker", quote)} · 空格攻击无守方补给`
        : "战斗补给：计算中…";
      const blocked = Boolean(quote?.attacker?.quote?.enabled && !quote.attacker.quote.available);
      supplySummary.classList.toggle("bad", blocked);
      const confirm = document.getElementById("confirmAttackPrep");
      if (confirm) confirm.disabled = !attackSupplyReady();
    }
    body.innerHTML = "";
    body.appendChild(buildLeadSelect(
      "攻方领导单位（AR）",
      prep.attackerUnitIds,
      prep.attackerLeadId,
      "attackerLead",
    ));
    if (prep.defenderUnitIds.length) {
      body.appendChild(buildLeadSelect(
        "守方领导单位（AR）",
        prep.defenderUnitIds,
        prep.defenderLeadId,
        "defenderLead",
      ));
    }
    const quote = state.combatSupplyQuote;
    if (quote && !quote.error) {
      body.appendChild(buildCombatSupplyAllocator("attacker", "攻方战斗补给"));
      if (prep.defenderUnitIds.length
        && !prep.defenderRefusesSupply
        && quote.defender?.quote?.enabled
        && quote.defender.costT > 0
        && quote.defender.quote.available) {
        body.appendChild(buildCombatSupplyAllocator("defender", "守方战斗补给"));
      }
    }
    const polygon = polygonForHexId(prep.defenderHex);
    if (polygon) polygon.classList.add("attack-target");
  }

  function cancelAttackPrep() {
    state.attackPrep = null;
    closeDumpAllocationPopover();
    renderAttackPrep();
    renderDumps(state.dumps);
  }

  function clearBarrageHighlight() {
    gridSvg.querySelectorAll("polygon.barrage-target, polygon.barrage-source").forEach(path => {
      path.classList.remove("barrage-target", "barrage-source");
    });
  }

  function openBarragePrep(targetHex) {
    const unitIds = selectionBarrageUnitIds();
    if (!unitIds.length) {
      log("炮兵射击：请先在右侧栏选中本阶段可射击的炮兵单位。");
      return;
    }
    state.barragePrep = {
      unitIds,
      targetHex,
      targetType: "combat",
      preview: null,
      error: null,
      supplyDumpId: null,
    };
    renderBarragePrep();
    void loadBarragePreview();
  }

  async function loadBarragePreview() {
    const prep = state.barragePrep;
    if (!prep) return;
    const token = ++state.barrageRequest;
    const query = `units=${encodeURIComponent(prep.unitIds.join(","))}&target=${encodeURIComponent(prep.targetHex)}&targetType=${encodeURIComponent(prep.targetType || "combat")}`;
    try {
      const preview = await fetchEngineJson(`/barrage-preview?${query}`);
      if (token !== state.barrageRequest || state.barragePrep !== prep) return;
      prep.preview = preview;
      renderBarragePrep();
    } catch (error) {
      if (token !== state.barrageRequest || state.barragePrep !== prep) return;
      prep.error = error.message;
      renderBarragePrep();
    }
  }

  function cancelBarragePrep() {
    state.barragePrep = null;
    state.barrageRequest += 1;
    renderBarragePrep();
  }

  function renderBarragePrep() {
    const panel = document.getElementById("barragePrepPanel");
    const summary = document.getElementById("barragePrepSummary");
    const body = document.getElementById("barragePrepBody");
    const confirm = document.getElementById("confirmBarrage");
    const targetTypeSelect = document.getElementById("barrageTargetType");
    if (!panel || !summary || !body) return;
    clearBarrageHighlight();
    const prep = state.barragePrep;
    if (!prep || !state.engine.connected) {
      panel.classList.add("hidden");
      summary.textContent = "";
      body.innerHTML = "";
      if (confirm) confirm.disabled = true;
      return;
    }
    panel.classList.remove("hidden");
    if (targetTypeSelect) targetTypeSelect.value = prep.targetType || "combat";
    const preview = prep.preview;
    if (!preview) {
      summary.textContent = prep.error
        ? `读取射击参数失败：${prep.error}`
        : `目标 ${prep.targetHex} · 计算中…`;
      body.innerHTML = "";
      if (confirm) confirm.disabled = true;
      return;
    }
    const shiftText = `${preview.shift >= 0 ? "+" : ""}${preview.shift}`;
    const targetTypeLabel = { combat: "战斗单位", airbase: "空军基地", port: "港口" }[preview.targetType] || "战斗单位";
    summary.textContent = `目标 ${preview.targetHex}（${targetTypeLabel}）· 射击 ${preview.strength}`
      + `${preview.strength !== preview.printedStrength ? `（印刷 ${preview.printedStrength}，DG 减半）` : ""}`
      + ` · 原始列 ${preview.baseColumn} → 修正后 ${preview.column}（${shiftText}）`
      + ` · 观察员 ${preview.spotter ? "有" : "无"} · 补给 ${preview.costT}T`;
    body.innerHTML = "";
    if (!preview.ok) {
      const reason = document.createElement("div");
      reason.className = "bad";
      reason.textContent = preview.reason || "当前无法射击。";
      body.appendChild(reason);
    }
    const detail = document.createElement("div");
    detail.className = "hint";
    detail.textContent = preview.targetType === "combat"
      ? `目标 ${preview.targetUnitIds.length} 个战斗单位 · ${preview.re} RE`
        + ` · 地形 ${preview.terrainClass}（${preview.terrainShift >= 0 ? "+" : ""}${preview.terrainShift}）`
        + ` · 目标密度 ${preview.reShift >= 0 ? "+" : ""}${preview.reShift}`
        + ` · 可用补给 ${preview.supplyAvailableT}T`
      : `设施目标：${targetTypeLabel}`
        + (preview.facility?.level !== undefined ? ` · 当前等级 ${preview.facility.level}` : "")
        + (preview.facility?.capacity !== undefined ? ` · 容量 ${preview.facility.capacity} · 损伤 ${preview.facility.damage ?? 0}/4` : "")
        + ` · 无地形/观察员修正 · 可用补给 ${preview.supplyAvailableT}T`;
    body.appendChild(detail);

    if (preview.supplyDumps.length) {
      const group = document.createElement("div");
      group.className = "choice-group";
      const title = document.createElement("div");
      title.className = "choice-title";
      title.textContent = "支付战斗补给（默认自动合计可达 SP 堆，也可指定单堆）";
      group.appendChild(title);
      const select = document.createElement("select");
      const auto = document.createElement("option");
      auto.value = "";
      auto.textContent = `自动：从可达 SP 堆合计支付（${preview.supplyAvailableT}T）`;
      select.appendChild(auto);
      for (const dump of preview.supplyDumps) {
        const option = document.createElement("option");
        option.value = dump.dumpId;
        option.textContent = `${dump.hex} · ${dump.t}T${dump.t < preview.costT ? "（不足）" : ""}`;
        select.appendChild(option);
      }
      select.value = prep.supplyDumpId || "";
      select.addEventListener("change", () => {
        prep.supplyDumpId = select.value || null;
        renderBarragePrep();
      });
      group.appendChild(select);
      body.appendChild(group);
    }

    const chosen = prep.supplyDumpId
      ? preview.supplyDumps.find(dump => dump.dumpId === prep.supplyDumpId)
      : null;
    const payable = prep.supplyDumpId
      ? Boolean(chosen && chosen.t >= preview.costT)
      : preview.supplyAvailableT >= preview.costT;
    if (confirm) confirm.disabled = !preview.ok || !payable;

    const targetPolygon = polygonForHexId(preview.targetHex);
    if (targetPolygon) targetPolygon.classList.add("barrage-target");
    for (const unitId of preview.unitIds) {
      const unit = state.engine.unitsById.get(unitId);
      const polygon = unit?.hex ? polygonForHexId(unit.hex) : null;
      if (polygon) polygon.classList.add("barrage-source");
    }
  }

  async function confirmBarrage() {
    const prep = state.barragePrep;
    const preview = prep?.preview;
    if (!prep || !preview || !preview.ok || state.actionBusy) return;
    if (prep.supplyDumpId) {
      const chosen = preview.supplyDumps.find(dump => dump.dumpId === prep.supplyDumpId);
      if (!chosen || chosen.t < preview.costT) {
        log("炮兵射击：所选 SP 堆不足以支付射击补给。");
        return;
      }
    } else if (preview.supplyAvailableT < preview.costT) {
      log("炮兵射击：可达 SP 合计不足以支付射击补给。");
      return;
    }
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "BARRAGE",
          unitIds: prep.unitIds,
          targetHex: prep.targetHex,
          targetType: prep.targetType || "combat",
          ...(prep.supplyDumpId ? { supplyDumpId: prep.supplyDumpId } : {}),
        }),
      });
      syncEngineState(result.state);
      logCombatEvents(result.events || []);
      state.barragePrep = null;
      renderBarragePrep();
      if (state.selected) showSelectionPanel(state.selected);
      log("炮兵射击完成。");
    } catch (error) {
      log(`炮兵射击被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  function confirmAttackPrep() {
    const prep = state.attackPrep;
    if (!prep) return;
    if (!attackSupplyReady()) {
      log("战斗补给分配尚未完成：每个参战方的分配合计必须等于所需 T。");
      return;
    }
    const attackerRatingUnitId = document.getElementById("attackerLead")?.value || prep.attackerLeadId;
    const defenderRatingUnitId = document.getElementById("defenderLead")?.value || prep.defenderLeadId;
    const attackerSupplyAllocations = combatSupplyAllocationPayload("attacker");
    const defenderSupplyAllocations = combatSupplyAllocationPayload("defender");
    state.attackPrep = null;
    closeDumpAllocationPopover();
    renderAttackPrep();
    renderDumps(state.dumps);
    const options = {
      attackerUnitIds: prep.attackerUnitIds,
      attackerRatingUnitId,
      defenderRatingUnitId,
      attackerSupplyAllocations,
      defenderSupplyAllocations,
      defenderRefusesSupply: Boolean(prep.defenderRefusesSupply),
    };
    if (prep.kind === "overrun") overrunWithSelection(prep.defenderHex, options);
    else declareAttackOn(prep.defenderHex, options);
  }

  async function submitCombatChoice(auto = false) {
    const pending = state.engine.pendingCombat;
    if (!pending || state.combatBusy || !state.engine.connected) return;
    if (pending.stage === "options" && !auto && !canSubmitCombatChoice(pending)) {
      log("还有战果/撤退方向未选择。选择“撤退”后请点击地图上的紫色格。");
      return;
    }
    const payload = { type: "COMBAT_CHOICE", combatId: pending.combatId };
    if (pending.stage === "options") {
      if (pending.attackerOptions > 0) {
        const option = auto
          ? (pending.attackerCanLoss ? "loss" : "retreat")
          : combatChoiceValue("attacker", "Option");
        const chosenLossUnits = auto ? [] : mixedLossUnitIds("attacker");
        if (option === "mixed") {
          const preview = state.combatChoice.mixedPreview?.attacker;
          payload.attackerLossCount = auto
            ? Math.min(1, pending.attackerOptions)
            : mixedLossCount("attacker");
          if (chosenLossUnits.length) payload.attackerLossUnitIds = chosenLossUnits;
          if (preview && preview.retreatDistance > 0) {
            const options = preview.unitRetreats && Object.keys(preview.unitRetreats).length
              ? preview.unitRetreats
              : null;
            if (options) {
              payload.attackerUnitRetreats = Object.fromEntries(Object.entries(options).map(([unitId, paths]) => [
                unitId,
                auto ? paths[0]?.hex : retreatDestination("attacker", unitId),
              ]).filter(([, hex]) => Boolean(hex)));
            } else {
              payload.attackerRetreatTo = auto
                ? preview.retreats?.[0]?.hex
                : combatChoiceValue("attacker", "RetreatTo");
            }
          }
        } else {
          payload.attackerOption = option;
          if (option === "loss" && chosenLossUnits.length) {
            payload.attackerLossUnitIds = chosenLossUnits;
          }
        }
        if (option === "retreat") {
          const options = perUnitRetreatOptions(pending, "attacker");
          if (options) {
            payload.attackerUnitRetreats = Object.fromEntries(Object.entries(options).map(([unitId, paths]) => [
              unitId,
              auto
                ? paths[0]?.hex
                : retreatDestination("attacker", unitId),
            ]).filter(([, hex]) => Boolean(hex)));
          } else {
            payload.attackerRetreatTo = auto
              ? pending.attackerRetreats?.[0]?.hex
              : combatChoiceValue("attacker", "RetreatTo");
          }
        }
      }
      if (pending.defenderOptions > 0) {
        const option = auto
          ? (pending.defenderCanLoss ? "loss" : "retreat")
          : combatChoiceValue("defender", "Option");
        const chosenLossUnits = auto ? [] : mixedLossUnitIds("defender");
        if (option === "mixed") {
          const preview = state.combatChoice.mixedPreview?.defender;
          payload.defenderLossCount = auto
            ? Math.min(1, pending.defenderOptions)
            : mixedLossCount("defender");
          if (chosenLossUnits.length) payload.defenderLossUnitIds = chosenLossUnits;
          if (preview && preview.retreatDistance > 0) {
            const options = preview.unitRetreats && Object.keys(preview.unitRetreats).length
              ? preview.unitRetreats
              : null;
            if (options) {
              payload.defenderUnitRetreats = Object.fromEntries(Object.entries(options).map(([unitId, paths]) => [
                unitId,
                auto ? paths[0]?.hex : retreatDestination("defender", unitId),
              ]).filter(([, hex]) => Boolean(hex)));
            } else {
              payload.defenderRetreatTo = auto
                ? preview.retreats?.[0]?.hex
                : combatChoiceValue("defender", "RetreatTo");
            }
          }
        } else {
          payload.defenderOption = option;
          if (option === "loss" && chosenLossUnits.length) {
            payload.defenderLossUnitIds = chosenLossUnits;
          }
        }
        if (option === "retreat") {
          const options = perUnitRetreatOptions(pending, "defender");
          if (options) {
            payload.defenderUnitRetreats = Object.fromEntries(Object.entries(options).map(([unitId, paths]) => [
              unitId,
              auto
                ? paths[0]?.hex
                : retreatDestination("defender", unitId),
            ]).filter(([, hex]) => Boolean(hex)));
          } else {
            payload.defenderRetreatTo = auto
              ? pending.defenderRetreats?.[0]?.hex
              : combatChoiceValue("defender", "RetreatTo");
          }
        }
      }
      // Never send `advance` here: the engine opens the advance step after
      // these options are applied. Sending `false` would silently skip
      // advance-after-combat, and auto-selecting units would bypass the
      // player's "which units advance" decision.
    } else {
      if (auto) {
        payload.advance = true;
        const eligible = pending.advanceEligibleUnitIds || [];
        if (eligible.length) payload.advanceUnitIds = [...eligible];
      } else {
        payload.advanceUnitIds = [...(state.combatChoice.advanceUnitIds || [])];
        payload.advance = payload.advanceUnitIds.length > 0;
      }
    }

    state.combatBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      syncEngineState(result.state);
      state.barrageMode = false;
      state.barragePrep = null;
      state.barrageRequest += 1;
      renderBarragePrep();
      applyCombatOutcomeEvents(result.events || []);
      logCombatEvents(result.events || []);
      state.combats = result.state.combats || state.combats;
      if (!result.state.pendingCombat) {
        state.attackSet.clear();
        renderAttackSelection();
        log("战果处理完成。");
      }
      renderCombats();
      renderCombatChoice();
      updateCounts();
      await refreshOverstack();
    } catch (error) {
      log(`战果选择被规则引擎拒绝：${error.message}`);
    } finally {
      state.combatBusy = false;
      updateEngineStatus();
    }
  }

  async function initEngine() {
    document.getElementById("endPhase")?.addEventListener("click", endEnginePhase);
    document.getElementById("refreshOverstack")?.addEventListener("click", refreshOverstack);
    document.getElementById("dismissOverstack")?.addEventListener("click", dismissOverstack);
    document.getElementById("confirmCombatChoice")?.addEventListener("click", () => submitCombatChoice(false));
    document.getElementById("autoCombatChoice")?.addEventListener("click", () => submitCombatChoice(true));
    document.getElementById("breakoutBtn")?.addEventListener("click", attemptBreakoutSelected);
    document.getElementById("confirmAttackPrep")?.addEventListener("click", confirmAttackPrep);
    document.getElementById("cancelAttackPrep")?.addEventListener("click", cancelAttackPrep);
    document.getElementById("defenderRefusesSupply")?.addEventListener("change", event => {
      if (!state.attackPrep) return;
      state.attackPrep.defenderRefusesSupply = Boolean(event.currentTarget.checked);
      if (state.attackPrep.defenderRefusesSupply) {
        state.combatSupplyAllocations.defender = new Map();
      }
      renderAttackPrep();
      renderDumps(state.dumps);
    });
    for (const button of document.querySelectorAll("[data-air-mission]")) {
      button.addEventListener("click", () => selectAirMission(button.dataset.airMission));
    }
    document.getElementById("airPlanDropBtn")?.addEventListener("click", () => {
      state.air.planMode = !state.air.planMode;
      state.air.mode = null;
      state.air.buildMode = false;
      state.air.hqDropId = null;
      state.air.hqMoveId = null;
      updateAirControls();
      if (state.air.planMode) {
        const turn = Math.max(
          state.engine.turn + 2,
          Number(document.getElementById("airdropTurn")?.value || state.engine.turn + 2),
        );
        log(`空投预计划：右键目标格（计划执行回合 T${turn}）。`);
      }
    });
    document.getElementById("airBuildBtn")?.addEventListener("click", () => {
      state.air.buildMode = !state.air.buildMode;
      state.air.mode = null;
      state.air.planMode = false;
      state.air.hqDropId = null;
      state.air.hqMoveId = null;
      updateAirControls();
      if (state.air.buildMode) log("建造/升级基地：右键工兵 2 格内目标格。");
    });
    document.getElementById("airClearMode")?.addEventListener("click", clearAirMode);
    document.getElementById("showPatrolZones")?.addEventListener("change", event => {
      state.air.showPatrolZones = Boolean(event.currentTarget.checked);
      renderPatrolZones();
    });
    document.getElementById("airCargoSp")?.addEventListener("input", event => {
      state.air.cargoSp = Math.max(0, Number(event.currentTarget.value) || 0);
    });
    document.getElementById("autoRetreat")?.addEventListener("change", event => {
      state.autoRetreat = Boolean(event.currentTarget.checked);
      const pending = state.engine.pendingCombat;
      if (pending && pending.stage === "options") {
        if (state.autoRetreat) applyAutoRetreatChoice(pending);
        else updateRetreatPickSide(pending);
        renderCombatChoice();
      }
    });
    try {
      const health = await refreshEngineState();
      log(`规则引擎已连接：${health.scenario || "scenario"} · ${sideLabel(health.side)} ${phaseLabel(health.phase)} · ${health.units ?? "?"} 个引擎算子`);
      if (AUTOSTART) {
        state.session = {
          active: true,
          mode: "solo",
          scenarioId: health.scenario || null,
          scenarioTitle: health.scenarioTitle || health.scenario || null,
          setupUnitIds: [],
        };
      }
      const engineState = await fetchEngineJson('/state');
      syncEngineState(engineState);
      await refreshOverstack();
      await refreshCombats();
      renderCombatChoice();
    } catch (error) {
      state.engine.connected = false;
      updateEngineStatus("连接失败");
      log(`规则引擎连接失败，移动已禁用：${error.message}`);
    }
  }

  async function endEnginePhase() {
    if (!state.engine.connected) return;
    if (state.settings.confirmEndPhase
      && !window.confirm(`确认结束 ${sideLabel(state.engine.side)} ${phaseLabel(state.engine.phase)}？`)) {
      return;
    }
    const button = document.getElementById("endPhase");
    button.disabled = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "END_PHASE" }),
      });
      syncEngineState(result.state);
      applyCombatOutcomeEvents(result.events || []);
      logCombatEvents(result.events || []);
      renderCombats();
      const event = result.events?.find(item => item.type === "PHASE_ADVANCED" || item.type === "TURN_ADVANCED");
      log(`END_PHASE → ${sideLabel(state.engine.side)} ${phaseLabel(state.engine.phase)}（回合 ${state.engine.turn}）`);
      if (event?.type === "RULE_NOT_IMPLEMENTED") log(event.message || "该阶段规则尚未实现。");
      state.attackSet.clear();
      renderAttackSelection();
      state.attackPrep = null;
      renderAttackPrep();
      if (state.selection.hexKey) {
        setSelectionFromStack(state.selection.hexKey, "all");
      }
      renderLegalMoves();
      await refreshCombats();
      if (state.settings.autoSave) {
        await saveCurrentGame(null, { auto: true, silent: true });
      }
    } catch (error) {
      log(`结束阶段被引擎拒绝：${error.message}`);
    } finally {
      await refreshOverstack();
      updateEngineStatus();
    }
  }

  function updateCounts() {
    document.getElementById("unitTotal").textContent = window.AUTOOCS_UNITS.length;
    document.getElementById("mapTotal").textContent = state.units.length;
    const sides = state.sides.length ? state.sides : ["axis", "soviet"];
    const counts = new Map(sides.map(side => [side, 0]));
    for (const unit of state.units) {
      const id = sideId(unit.side);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const slots = [
      ["axisTotal", "axisTotalLabel"],
      ["sovietTotal", "sovietTotalLabel"],
    ];
    for (const [index, [valueId, labelId]] of slots.entries()) {
      const side = sides[index];
      const value = document.getElementById(valueId);
      const label = document.getElementById(labelId);
      if (value) value.textContent = side == null ? "—" : String(counts.get(side) ?? 0);
      if (label) label.textContent = side == null ? "—" : sideDisplayName(side);
    }
  }

  function hexCenter(col, row) {
    const { dx, dy, originX, originY } = MAP.grid;
    if (MAP.orientation === "pointy-top") {
      return {
        x: originX + col * dx + (row % 2) * dx / 2,
        y: originY + row * dy,
      };
    }
    return {
      x: originX + col * dx,
      y: originY + row * dy + (col % 2) * dy / 2,
    };
  }

  function pointToHex(px, py) {
    const { dx, dy, originX, originY } = MAP.grid;
    if (MAP.orientation === "pointy-top") {
      const row = Math.round((py - originY) / dy);
      const col = Math.round((px - originX - (row % 2) * dx / 2) / dx);
      return { col, row, center: hexCenter(col, row) };
    }
    const col = Math.round((px - originX) / dx);
    const row = Math.round((py - originY - (col % 2) * dy / 2) / dy);
    return { col, row, center: hexCenter(col, row) };
  }

  function hexKey(hex) {
    return `${hex.col}:${hex.row}`;
  }

  function snapUnitToHexCenter(unit) {
    if (/Boundary/i.test(unit.name || unit.factory || "")) return;
    const anchored = {
      x: unit.x - MAP.vsavToMap.x,
      y: unit.y - MAP.vsavToMap.y,
    };
    const hex = pointToHex(anchored.x, anchored.y);
    const center = hex.center;
    const bounds = MAP.grid.bounds;
    const inSheet =
      center.x >= bounds.x1 && center.x <= bounds.x2 &&
      center.y >= bounds.y1 && center.y <= bounds.y2;
    if (inSheet && Math.hypot(anchored.x - center.x, anchored.y - center.y) <= 8) {
      unit.x = center.x;
      unit.y = center.y;
    }
  }

  function hexPolygonPoints(center) {
    const radius = MAP.orientation === "pointy-top"
      ? MAP.grid.dx / Math.sqrt(3)
      : MAP.grid.dy / Math.sqrt(3);
    const startAngle = MAP.orientation === "pointy-top" ? 30 : 0;
    const points = [];
    for (let index = 0; index < 6; index += 1) {
      const angle = Math.PI / 180 * (startAngle + 60 * index);
      points.push(`${center.x + radius * Math.cos(angle)},${center.y + radius * Math.sin(angle)}`);
    }
    return points.join(" ");
  }

  function buildGrid() {
    const fragment = document.createDocumentFragment();
    const { minCol, maxCol, minRow, maxRow } = MAP.grid;
    for (let col = minCol; col <= maxCol; col += 1) {
      for (let row = minRow; row <= maxRow; row += 1) {
        const center = hexCenter(col, row);
        const bounds = MAP.grid.bounds;
        const radius = MAP.grid.dy / Math.sqrt(3);
        if (center.x < bounds.x1 - radius || center.x > bounds.x2 + radius || center.y < bounds.y1 - MAP.grid.dy / 4 || center.y > bounds.y2 + MAP.grid.dy / 4) continue;
        const polygon = document.createElementNS("http://www.w3.org/2000/svg", "polygon");
        polygon.setAttribute("points", hexPolygonPoints(center));
        polygon.setAttribute("fill", "none");
        polygon.setAttribute("vector-effect", "non-scaling-stroke");
        polygon.dataset.col = col;
        polygon.dataset.row = row;
        polygon.dataset.key = `${col}:${row}`;
        polygon.dataset.cx = center.x;
        polygon.dataset.cy = center.y;
        fragment.appendChild(polygon);
      }
    }
    gridSvg.appendChild(fragment);
  }

  function adjacentHexes(hex) {
    const oddStagger = (MAP.stagger || "odd") === "odd";
    let offsets;
    if (MAP.orientation === "pointy-top") {
      const oddRow = hex.row % 2 !== 0;
      const useOffsetRow = oddStagger ? oddRow : !oddRow;
      offsets = useOffsetRow
        ? [[1, 0], [1, 1], [0, 1], [-1, 0], [0, -1], [1, -1]]
        : [[1, 0], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1]];
    } else {
      const oddColumn = hex.col % 2 !== 0;
      const useOffsetColumn = oddStagger ? !oddColumn : oddColumn;
      offsets = useOffsetColumn
        ? [[0, -1], [1, -1], [1, 0], [0, 1], [-1, 0], [-1, -1]]
        : [[0, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0]];
    }
    return offsets.map(([dc, dr]) => {
      const col = hex.col + dc;
      const row = hex.row + dr;
      return { col, row, key: `${col}:${row}`, center: hexCenter(col, row) };
    }).filter(candidate =>
      candidate.col >= MAP.grid.minCol &&
      candidate.col <= MAP.grid.maxCol &&
      candidate.row >= MAP.grid.minRow &&
      candidate.row <= MAP.grid.maxRow
    );
  }

  function selectedHex() {
    if (!state.selected) return null;
    return pointToHex(state.selected.x, state.selected.y);
  }

  function selectedHexId() {
    const hex = selectedHex();
    return hex ? globalToHexId(hex) : null;
  }

  function stackAtHexKey(key) {
    return state.units
      .filter(unit => hexKey(pointToHex(unit.x, unit.y)) === key)
      .sort((a, b) => b.zorder - a.zorder);
  }

  function activeSideName() {
    return state.engine.side ? sideId(state.engine.side) : null;
  }

  function friendlyStackAt(key) {
    const side = activeSideName();
    return stackAtHexKey(key).filter(unit => {
      if (side && sideId(unit.side) !== side) return false;
      return state.engine.unitsById.has(String(unit.id));
    });
  }

  function selectionUnitIds() {
    const { unitIds, picked } = state.selection;
    const side = activeSideName();
    return unitIds
      .filter(unit => picked.has(String(unit.id))
        && state.engine.unitsById.has(String(unit.id))
        && (!side || sideId(unit.side) === side))
      .map(unit => String(unit.id));
  }

  function selectionMovableUnitIds() {
    return selectionUnitIds().filter(unitId => engineCanMoveNow(state.engine.unitsById.get(unitId)));
  }

  function selectionIsStack() {
    return state.selection.picked.size > 1;
  }

  function clearSelection() {
    unitElements.forEach(element => element.classList.remove("selected"));
    state.selected = null;
    state.lastPick = null;
    state.attackPrep = null;
    renderAttackPrep();
    state.barrageMode = false;
    state.barragePrep = null;
    renderBarragePrep();
    state.air.mode = null;
    state.air.buildMode = false;
    state.air.planMode = false;
    state.air.hqDropId = null;
    state.air.hqMoveId = null;
    state.air.cargoUnitIds.clear();
    state.selection = { hexKey: null, hexId: null, unitIds: [], picked: new Set(), cycle: -1 };
    state.reach = { entries: [], byId: new Map(), overrunTargets: new Set(), unitIds: [] };
    document.getElementById("selectionEmpty").classList.remove("hidden");
    document.getElementById("selectionDetails").classList.add("hidden");
    document.getElementById("transportPanel")?.classList.add("hidden");
    stackList.textContent = "无选中格。";
    stackList.classList.add("empty");
    clearLegalHighlights();
    if (isGroundAttackPhase()) renderAttackSelection();
    applyStackVisuals();
    updateAirControls();
  }

  function clearLegalHighlights() {
    gridSvg.querySelectorAll("polygon.legal, polygon.overrun-target, polygon.attack-source").forEach(path => {
      path.classList.remove("legal", "overrun-target", "attack-source");
      path.removeAttribute("data-cost");
    });
  }

  function renderTransportDisplacement() {
    gridSvg.querySelectorAll("polygon.transport-displacement").forEach(path => {
      path.classList.remove("transport-displacement");
    });
    const pending = state.engine.pendingTransportDisplacements?.[0];
    if (!pending) {
      state.lastTransportPendingId = null;
      return;
    }
    for (const hexId of pending.candidates || []) {
      const polygon = polygonForHexId(hexId);
      if (polygon) polygon.classList.add("transport-displacement");
    }
    if (state.lastTransportPendingId !== pending.id) {
      state.lastTransportPendingId = pending.id;
      log(`OCS 9.14c：运输余部需要选择移动方向（${pending.maxDistance} 格内），点击蓝色虚线格放置。`);
    }
  }

  async function chooseTransportDisplacement(hexId) {
    const pending = state.engine.pendingTransportDisplacements?.[0];
    if (!pending || state.actionBusy) return;
    if (!(pending.candidates || []).includes(hexId)) {
      log(`${hexId} 不是本次运输余部可用的移动格。`);
      return;
    }
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "CHOOSE_TRANSPORT_DISPLACEMENT",
          pendingId: pending.id,
          toHex: hexId,
        }),
      });
      syncEngineState(result.state);
      logCombatEvents(result.events || []);
    } catch (error) {
      log(`运输余部移动被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  function reinforcementUnitLabel(setup) {
    const source = rawMapUnits.find(unit => String(unit.id) === String(setup.unitId));
    return source?.name || setup.unitId;
  }

  function renderReinforcementPanel() {
    gridSvg.querySelectorAll("polygon.reinforcement-target").forEach(path => {
      path.classList.remove("reinforcement-target");
    });
    const pending = state.engine.pendingReinforcements?.[0] || null;
    const summary = document.getElementById("reinforcementSummary");
    const list = document.getElementById("reinforcementList");
    if (!summary || !list) return;
    list.replaceChildren();
    list.classList.toggle("empty", !pending);
    if (!pending) {
      state.lastReinforcementPendingId = null;
      summary.textContent = state.engine.phase === "reinforcement"
        ? "本回合没有待抵达增援。"
        : "暂无待抵达增援。";
      list.textContent = "无待放置增援。";
      return;
    }
    const candidateHexes = pending.candidateHexes || [];
    for (const hexId of candidateHexes) {
      const polygon = polygonForHexId(hexId);
      if (polygon) polygon.classList.add("reinforcement-target");
    }
    summary.textContent = `${sideDisplayName(pending.side)}增援待抵达：点击地图绿色高亮格选择入口。`;
    const row = document.createElement("div");
    row.className = `reinforcement-row side-${sideId(pending.side)}`;
    const title = document.createElement("div");
    title.className = "air-base-title";
    title.textContent = `${pending.reinforcementId} · ${sideDisplayName(pending.side)}`;
    row.appendChild(title);
    const units = document.createElement("div");
    units.className = "reinforcement-units";
    units.textContent = pending.units
      .map(setup => reinforcementUnitLabel(setup))
      .join("、");
    row.appendChild(units);
    const status = document.createElement("div");
    status.className = "air-base-status";
    const supplySp = (pending.supplies || [])
      .reduce((sum, supply) => sum + (Number(supply.sp) || 0), 0);
    status.textContent = `${pending.units.length} 个单位`
      + (supplySp > 0 ? ` · ${supplySp} SP` : "")
      + ` · 可选抵达格 ${candidateHexes.length} 个`
      + (candidateHexes.length === 1 ? `（${candidateHexes[0]}）` : "");
    row.appendChild(status);
    const buttons = document.createElement("div");
    buttons.className = "buttons";
    for (const hexId of candidateHexes) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = hexId;
      button.title = `将 ${pending.reinforcementId} 放置在 ${hexId}`;
      button.addEventListener("click", () => void placePendingReinforcement(pending.id, hexId));
      buttons.appendChild(button);
    }
    row.appendChild(buttons);
    list.appendChild(row);
    if (state.lastReinforcementPendingId !== pending.id) {
      state.lastReinforcementPendingId = pending.id;
      log(`增援待抵达：${pending.reinforcementId} · 点击绿色高亮抵达格放置 ${pending.units.length} 个单位`
        + (supplySp > 0 ? `和 ${supplySp} SP` : "") + "。");
    }
  }

  async function placePendingReinforcement(pendingId, hexId) {
    if (state.actionBusy || !state.engine.connected) return;
    const pending = (state.engine.pendingReinforcements || [])
      .find(candidate => candidate.id === pendingId);
    if (!pending) return;
    if (!(pending.candidateHexes || []).includes(hexId)) {
      log(`${hexId} 不是 ${pending.reinforcementId} 的可选抵达格。`);
      return;
    }
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "PLACE_REINFORCEMENT",
          pendingId,
          hex: hexId,
        }),
      });
      syncEngineState(result.state);
      logCombatEvents(result.events || []);
      const placed = (result.events || []).find(event => event.type === "REINFORCEMENT_PLACED");
      if (placed) {
        log(`${placed.reinforcementId} 已抵达 ${placed.hex}（${placed.unitIds.length} 个单位`
          + (placed.supplySp ? `、${placed.supplySp} SP` : "") + "）。");
      }
    } catch (error) {
      log(`增援放置被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  async function renderZocOverlay() {
    const requestToken = ++state.zocRequest;
    clearSideClasses(gridSvg, "polygon.zoc", "zoc");
    gridSvg.querySelectorAll("polygon.zoc").forEach(path => path.classList.remove("zoc"));
    if (!state.zocSide || !state.engine.connected) return;
    try {
      const result = await fetchEngineJson(`/zoc?side=${encodeURIComponent(state.zocSide)}`);
      if (requestToken !== state.zocRequest) return;
      for (const hexId of result.hexes || []) {
        const polygon = polygonForHexId(hexId);
        if (polygon) polygon.classList.add("zoc", `zoc-${sideId(state.zocSide)}`);
      }
    } catch (error) {
      if (requestToken === state.zocRequest) log(`读取 ZOC 失败：${error.message}`);
    }
  }

  const AIR_MISSION_LABELS = {
    strike: "空中射击",
    hipShoot: "低空扫射",
    sweep: "战机扫荡",
    trainbusting: "运输破坏",
    transport: "空运",
    drop: "空投",
    transfer: "基地转移",
  };

  function airPhaseAllowed() {
    if (state.engine.flightWeather === "noFlight") return false;
    if (state.engine.flightWeather === "limited") return state.engine.phase === "movement";
    return ["movement", "combat", "reaction", "exploit"].includes(state.engine.phase);
  }

  function airMissionPhaseAllowed(mission) {
    const phase = state.engine.phase;
    if (state.engine.flightWeather === "noFlight") return false;
    if (state.engine.flightWeather === "limited" && phase !== "movement") return false;
    if (mission === "hipShoot" || mission === "sweep") return phase === "movement";
    if (mission === "strike" || mission === "trainbusting") {
      return ["combat", "reaction", "exploit"].includes(phase);
    }
    if (mission === "transport" || mission === "drop" || mission === "transfer") {
      return ["movement", "reaction", "exploit"].includes(phase);
    }
    return false;
  }

  function selectedAirUnitIds() {
    return selectionUnitIds().filter(unitId => {
      const unit = state.engine.unitsById.get(unitId);
      return isEngineAircraft(unit) && unit.side === state.engine.side;
    });
  }

  function selectedActiveAirUnitIds() {
    return selectedAirUnitIds().filter(unitId => state.engine.unitsById.get(unitId)?.active);
  }

  function selectedAirdropUnits() {
    return selectionUnitIds()
      .map(unitId => state.engine.unitsById.get(unitId))
      .filter(unit => unit
        && unit.side === state.engine.side
        && unit.airdropCapable
        && Boolean(unit.hex));
  }

  function renderAirMarkers(bases = []) {
    if (!airbasesLayer) return;
    airbasesLayer.replaceChildren();
    for (const base of bases) {
      const globalHex = dHexToGlobal(base.hex);
      if (!globalHex) continue;
      const center = hexCenter(globalHex.col, globalHex.row);
      const marker = document.createElement("div");
      marker.className = `airbase-marker side-${sideId(base.side)}`;
      marker.style.left = `${center.x}px`;
      marker.style.top = `${center.y}px`;
      marker.textContent = base.airstrip ? "AS" : `L${base.level}`;
      marker.title = `${sideDisplayName(base.side)} 空军基地 ${base.hex}`
        + ` · ${base.airstrip ? "简易机场" : `等级 ${base.level}`}`
        + ` · 活跃 ${base.activeCount}/${base.activeCap}`
        + (base.inactiveCount ? ` · 不活跃 ${base.inactiveCount}` : "");
      airbasesLayer.appendChild(marker);
    }
  }

  function renderAirHqMarkers() {
    if (!airHqsLayer) return;
    airHqsLayer.replaceChildren();
    for (const hq of state.air.airHqs || []) {
      const globalHex = dHexToGlobal(hq.hex);
      if (!globalHex) continue;
      const center = hexCenter(globalHex.col, globalHex.row);
      const marker = document.createElement("div");
      marker.className = `air-hq-marker side-${sideId(state.engine.side)}`
        + (hq.reorganizing ? " reorganizing" : "");
      marker.style.left = `${center.x}px`;
      marker.style.top = `${center.y}px`;
      marker.textContent = hq.reorganizing ? "HQ·R" : "HQ";
      marker.title = `${hq.name} · ${hq.command} · ${hq.hex} · 半径 ${hq.range}`
        + `${hq.reorganizing ? " · 重整" : ""}`;
      airHqsLayer.appendChild(marker);
    }
  }

  function renderPatrolZones() {
    gridSvg.querySelectorAll("polygon.patrol-zone").forEach(path => {
      path.classList.remove("patrol-zone");
    });
    clearSideClasses(gridSvg, "polygon.patrol-zone", "patrol");
    if (!state.air.showPatrolZones) return;
    const side = state.engine.side || state.sides[0];
    if (!side) return;
    for (const hexId of state.air.patrolZones[side] || []) {
      const polygon = polygonForHexId(hexId);
      if (polygon) polygon.classList.add("patrol-zone", `patrol-${sideId(side)}`);
    }
  }

  function updateAirControls() {
    const summary = document.getElementById("airSummary");
    const hint = document.getElementById("airMissionHint");
    const cargoPanel = document.getElementById("airCargoPanel");
    if (!summary || !hint) return;
    const selected = selectedAirUnitIds();
    const active = selectedActiveAirUnitIds();
    const mode = state.air.mode;
    const phaseOk = airPhaseAllowed();
    summary.textContent = !state.engine.connected
      ? "引擎未连接。"
      : state.engine.flightWeather === "noFlight"
        ? "当前飞行条件为禁飞（No Flight）：不能执行空中任务，但可正常整备。"
        : state.engine.flightWeather === "limited" && state.engine.phase !== "movement"
          ? "当前飞行条件为受限（Limited）：只能在移动阶段执行空中任务。"
      : !phaseOk
        ? `${phaseLabel(state.engine.phase)}不能执行空中任务（仅移动/战斗/反应/进击）。`
        : active.length
          ? `已选 ${active.length} 架活跃飞机${mode ? ` · 任务：${AIR_MISSION_LABELS[mode]}` : ""}`
          : "选择己方活跃飞机后，选择任务并右键目标格。";
    for (const button of document.querySelectorAll("[data-air-mission]")) {
      const mission = button.dataset.airMission;
      const needsCargo = mission === "transport" || mission === "drop";
      const limitedHipShoot = mission === "hipShoot" && state.engine.flightWeather === "limited";
      const phaseAllowed = airMissionPhaseAllowed(mission);
      button.disabled = !phaseAllowed || active.length === 0 || limitedHipShoot;
      button.classList.toggle("active", state.air.mode === mission);
      button.title = limitedHipShoot
        ? "受限飞行条件下不能执行低空扫射（TTW 1.8）。"
        : mission === "strike"
          ? "空中射击属于射击环节：在战斗/反应/进击阶段执行，移动阶段不能执行（OCS 10.2a）。"
          : mission === "hipShoot"
            ? "低空扫射只在移动阶段执行。"
            : needsCargo
              ? "选择任务后，在下方填写 SP 并勾选需空运/空投的地面单位。"
              : "选择任务后右键地图目标格。";
    }
    const buildButton = document.getElementById("airBuildBtn");
    if (buildButton) {
      const engineerSelected = selectionUnitIds().some(unitId => {
        const unit = state.engine.unitsById.get(unitId);
        return unit?.engineer && !unit.moved && unit.mode === "combat";
      });
      buildButton.disabled = state.engine.phase !== "movement" || !engineerSelected;
      buildButton.classList.toggle("active", state.air.buildMode);
      buildButton.title = "需要一个未移动、战斗模式的工兵，且目标在其 2 格内。";
    }
    const planButton = document.getElementById("airPlanDropBtn");
    if (planButton) {
      const paratroops = selectedAirdropUnits();
      planButton.disabled = state.engine.phase !== "supply" || !paratroops.length;
      planButton.classList.toggle("active", state.air.planMode);
      planButton.title = "Supply 阶段：选中一个可空投伞兵后，右键计划空投目标格。";
    }
    const turnInput = document.getElementById("airdropTurn");
    if (turnInput && Number(turnInput.value || 0) < state.engine.turn + 2) {
      turnInput.value = String(state.engine.turn + 2);
    }
    if (cargoPanel) {
      cargoPanel.classList.toggle("hidden", !mode || (mode !== "transport" && mode !== "drop"));
    }
    const returnRow = document.getElementById("airReturnBaseRow");
    const returnSelect = document.getElementById("airReturnBase");
    if (returnRow && returnSelect) {
      const isTransport = mode === "transport";
      returnRow.classList.toggle("hidden", !isTransport);
      if (isTransport) {
        const side = state.engine.side || state.sides[0];
        const bases = (state.air.bases || [])
          .filter(base => base.side === side)
          .map(base => base.hex)
          .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
        const current = returnSelect.value;
        returnSelect.replaceChildren();
        const home = document.createElement("option");
        home.value = "";
        home.textContent = "返回原基地";
        returnSelect.appendChild(home);
        for (const hex of bases) {
          const option = document.createElement("option");
          option.value = hex;
          option.textContent = `降落到 ${hex}`;
          returnSelect.appendChild(option);
        }
        returnSelect.value = bases.includes(current) ? current : "";
      }
    }
    if (state.air.planMode) {
      hint.textContent = "空投预计划：右键目标格。计划至少提前两个回合，可在 Supply 阶段延后或取消。";
    } else if (state.air.hqMoveId) {
      hint.textContent = "移动空军 HQ：右键目标格。只能停在村庄/城市或友军空军基地，并远离有补的敌方战斗单位。";
    } else if (state.air.hqDropId) {
      hint.textContent = "空军 HQ 空运：右键 60 格内友军格。空军基地 2SP，其它友军格 1SP；每局一次。";
    } else if (mode) {
      hint.textContent = mode === "strike"
        ? "战斗阶段射击环节：右键敌方地面堆叠、敌方空军基地或设施格。"
        : mode === "hipShoot"
          ? "右键相邻有己方地面观察员的敌方地面堆叠；仅限一架具备低空能力的轴心飞机。"
          : mode === "sweep"
            ? "右键含活跃敌机的敌方空军基地。"
            : mode === "trainbusting"
              ? "右键敌方铁路/道路目标格；成功放置 TZ 标志。"
              : mode === "transport"
                ? "右键己方空军基地；填写 SP 或勾选货物。可在下方选择降落到其他基地（OCS 21.12a）。"
                : mode === "drop"
                  ? "右键空投目标格；战斗单位空投需在移动阶段且预先计划。"
                  : "右键己方空军基地，进行 2 倍航程内的基地转移。";
    } else if (state.air.buildMode) {
      hint.textContent = "建造/升级模式：右键工兵 2 格内目标格。新建简易机场 1T；升级 1 SP。";
    } else {
      hint.textContent = "";
    }
    renderAirCargoUnits();
  }

  function eligibleCargoUnits() {
    const aircraft = selectedActiveAirUnitIds()
      .map(unitId => state.engine.unitsById.get(unitId))
      .filter(Boolean);
    const bases = new Set(aircraft.map(unit => unit.baseHex).filter(Boolean));
    if (!bases.size) return [];
    return [...state.engine.unitsById.values()].filter(unit =>
      unit.side === state.engine.side
      && unit.hex
      && bases.has(unit.hex)
      && unit.type !== "aircraft"
      && unit.type !== "formation"
      && unit.mode === "movement"
      && (unit.movementType || "leg") === "leg"
      && (unit.moveModeMA ?? unit.movementAllowance) <= 10
    );
  }

  function renderAirCargoUnits() {
    const box = document.getElementById("airCargoUnits");
    if (!box) return;
    box.replaceChildren();
    if (!state.air.mode || (state.air.mode !== "transport" && state.air.mode !== "drop")) return;
    const units = eligibleCargoUnits();
    if (!units.length) {
      const empty = document.createElement("div");
      empty.className = "hint";
      empty.textContent = "起飞基地内无可空运/空投的步行 MA≤10 单位。";
      box.appendChild(empty);
      return;
    }
    for (const unit of units) {
      const label = document.createElement("label");
      label.className = "air-cargo-unit";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = state.air.cargoUnitIds.has(String(unit.id));
      input.addEventListener("change", () => {
        if (input.checked) state.air.cargoUnitIds.add(String(unit.id));
        else state.air.cargoUnitIds.delete(String(unit.id));
      });
      const text = document.createElement("span");
      text.textContent = `${unit.name || unit.id} · ${unit.stackPoints}RE · ${unit.airdropCapable ? "可空投" : "仅空运"}`;
      label.appendChild(input);
      label.appendChild(text);
      box.appendChild(label);
    }
  }

  async function renderAirPanel() {
    if (!state.engine.connected) return;
    const requestToken = ++state.air.request;
    try {
      const side = state.engine.side || state.sides[0];
      if (!side) return;
      const result = await fetchEngineJson(`/air?side=${encodeURIComponent(side)}`);
      if (requestToken !== state.air.request) return;
      state.air.bases = result.airbases || [];
      state.air.patrolZones = result.patrolZones || {};
      state.air.missions = result.missions || [];
      state.air.trainbusting = result.trainbusting || [];
      state.air.airHqs = result.airHqs || [];
      state.air.airdropPlans = result.airdropPlans || [];
      renderAirMarkers(state.air.bases);
      renderAirHqMarkers();
      renderPatrolZones();
      const list = document.getElementById("airBaseList");
      if (list) {
        list.replaceChildren();
        list.classList.toggle("empty", !state.air.bases.length);
        if (!state.air.bases.length) {
          list.textContent = "暂无空军基地。";
        } else {
          for (const base of state.air.bases) {
            const row = document.createElement("div");
      row.className = `air-base-row side-${sideId(base.side)}`;
            const title = document.createElement("div");
            title.className = "air-base-title";
            title.textContent = `${base.hex} · ${base.airstrip ? "简易机场" : `L${base.level}`} · ${sideDisplayName(base.side)}`;
            row.appendChild(title);
            const status = document.createElement("div");
            status.className = "air-base-status";
            status.textContent = `活跃 ${base.activeCount}/${base.activeCap} · 不活跃 ${base.inactiveCount}`
              + (base.servicedThisPhase ? " · 本阶段已整备" : "");
            row.appendChild(status);
            const aircraftNames = (base.aircraft || [])
              .map(unit => `${unit.name || unit.id}${unit.active ? "（活跃）" : "（不活跃）"}`)
              .join("、");
            if (aircraftNames) {
              const names = document.createElement("div");
              names.className = "air-base-aircraft";
              names.textContent = aircraftNames;
              row.appendChild(names);
            }
            if (base.side === state.engine.side
              && state.engine.phase === "supply"
              && !base.servicedThisPhase
              && base.inactiveCount > 0) {
              const button = document.createElement("button");
              button.className = "air-service-btn";
              button.textContent = `整备 ${Math.min(base.serviceCapacity, base.inactiveCount)} 架（1T）`;
              button.addEventListener("click", () => serviceAirbase(base.hex));
              row.appendChild(button);
            }
            list.appendChild(row);
          }
        }
      }
      renderAirHqs();
      renderAirdropPlans();
      updateAirControls();
    } catch (error) {
      log(`读取空军状态失败：${error.message}`);
    }
  }

  function renderAirHqs() {
    const list = document.getElementById("airHqList");
    if (!list) return;
    list.replaceChildren();
    const hqs = state.air.airHqs || [];
    list.classList.toggle("empty", !hqs.length);
    if (!hqs.length) {
      list.textContent = "暂无空军 HQ。";
      return;
    }
    for (const hq of hqs) {
      const row = document.createElement("div");
      row.className = `air-hq-row side-${sideId(state.engine.side)}`;
      const title = document.createElement("div");
      title.className = "air-base-title";
      title.textContent = `${hq.name} · ${hq.command}`;
      row.appendChild(title);
      const status = document.createElement("div");
      status.className = "air-base-status";
      status.textContent = `${hq.hex} · 任务半径 ${hq.range} 格 · `
        + `${hq.reorganizing ? "重整" : "进攻/正常"}（自 T${hq.statusSinceTurn}）`
        + (hq.dropAvailable ? " · 空运补给可用" : "");
      row.appendChild(status);
      const buttons = document.createElement("div");
      buttons.className = "buttons";
      if (hq.dropAvailable) {
        const drop = document.createElement("button");
        drop.textContent = state.air.hqDropId === hq.id ? "取消投送" : "空投补给";
        drop.classList.toggle("active", state.air.hqDropId === hq.id);
        drop.addEventListener("click", () => {
          state.air.hqDropId = state.air.hqDropId === hq.id ? null : hq.id;
          state.air.planMode = false;
          state.air.mode = null;
          state.air.buildMode = false;
          updateAirControls();
          log(state.air.hqDropId
            ? `${hq.command}：右键 60 格内友军格投送补给（空军基地 2SP，其它 1SP）。`
            : "已取消空军 HQ 投送。");
        });
        buttons.appendChild(drop);
      }
      const move = document.createElement("button");
      move.textContent = state.air.hqMoveId === hq.id ? "取消移动" : "移动 HQ";
      move.classList.toggle("active", state.air.hqMoveId === hq.id);
      move.disabled = state.engine.phase !== "movement";
      move.title = "移动阶段：右键目标格。必须停在村庄/城市或友军空军基地，并远离有补的敌方战斗单位。";
      move.addEventListener("click", () => {
        state.air.hqMoveId = state.air.hqMoveId === hq.id ? null : hq.id;
        state.air.planMode = false;
        state.air.mode = null;
        state.air.buildMode = false;
        state.air.hqDropId = null;
        updateAirControls();
        log(state.air.hqMoveId
          ? `${hq.command}：右键目标格移动 HQ。`
          : "已取消 HQ 移动。");
      });
      buttons.appendChild(move);
      const frontRule = state.engine.titleRules?.air?.frontStatus;
      const frontSideAllowed = !frontRule?.sides
        || frontRule.sides.includes(sideId(state.engine.side));
      if (hq.command && frontRule?.enabled && frontSideAllowed) {
        const toggle = document.createElement("button");
        toggle.textContent = hq.reorganizing ? "转为进攻状态" : "转为重整状态";
        toggle.disabled = state.engine.phase !== (frontRule.phase || "reinforcement");
        toggle.title = `${sideDisplayName(state.engine.side)}增援阶段可切换；每种状态至少保持 ${frontRule.minTurns || 3} 回合。`;
        toggle.addEventListener("click", () => toggleFrontStatus(hq));
        buttons.appendChild(toggle);
      }
      if (buttons.childElementCount) row.appendChild(buttons);
      list.appendChild(row);
    }
  }

  function renderAirdropPlans() {
    const box = document.getElementById("airdropPlanList");
    if (!box) return;
    box.replaceChildren();
    const plans = (state.air.airdropPlans || []).filter(plan => plan.status === "planned");
    if (!plans.length) {
      box.textContent = "无空投计划。Supply 阶段选中伞兵后右键目标格。";
      return;
    }
    for (const plan of plans) {
      const unit = state.engine.unitsById.get(String(plan.unitId));
      const row = document.createElement("div");
      row.className = "airdrop-plan-row";
      const text = document.createElement("div");
      text.textContent = `${unit?.name || plan.unitId} · T${plan.dropTurn} → ${plan.targetHex}`;
      row.appendChild(text);
      const buttons = document.createElement("div");
      buttons.className = "buttons";
      const delay = document.createElement("button");
      delay.textContent = "延后 1 回合";
      delay.disabled = state.engine.phase !== "supply";
      delay.addEventListener("click", () => changeAirdropPlan("DELAY_AIRDROP", plan.id));
      const cancel = document.createElement("button");
      cancel.textContent = "取消计划";
      cancel.disabled = state.engine.phase !== "supply";
      cancel.addEventListener("click", () => changeAirdropPlan("CANCEL_AIRDROP", plan.id));
      buttons.appendChild(delay);
      buttons.appendChild(cancel);
      row.appendChild(buttons);
      box.appendChild(row);
    }
  }

  async function changeAirdropPlan(type, planId) {
    if (state.actionBusy) return;
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type, planId }),
      });
      syncEngineState(result.state);
      logCombatEvents(result.events || []);
      await renderAirPanel();
    } catch (error) {
      log(`空投计划变更被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  async function toggleFrontStatus(hq) {
    if (state.actionBusy) return;
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "SET_FRONT_STATUS",
          hqUnitId: hq.id,
          reorganizing: !hq.reorganizing,
        }),
      });
      syncEngineState(result.state);
      logCombatEvents(result.events || []);
      log(`${hq.command} 转为${hq.reorganizing ? "进攻/正常" : "重整"}状态。`);
      await renderAirPanel();
    } catch (error) {
      log(`方面军状态切换被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  async function executeAirdropPlan(hexId) {
    if (!state.air.planMode || state.actionBusy) return;
    const units = selectedAirdropUnits();
    if (!units.length) {
      log("先在右侧堆叠栏选中一个可空投的伞兵单位。");
      return;
    }
    const unit = units[0];
    const dropTurn = Math.max(
      state.engine.turn + 2,
      Number(document.getElementById("airdropTurn")?.value || state.engine.turn + 2),
    );
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "PLAN_AIRDROP",
          unitId: unit.id,
          targetHex: hexId,
          dropTurn,
        }),
      });
      syncEngineState(result.state);
      logCombatEvents(result.events || []);
      log(`空投计划：${unit.name || unit.id} 于 T${dropTurn} 降落在 ${hexId}。`);
      state.air.planMode = false;
      await renderAirPanel();
    } catch (error) {
      log(`空投计划被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  async function executeAirHqDrop(hexId) {
    if (!state.air.hqDropId || state.actionBusy) return;
    const hq = state.air.airHqs.find(candidate => candidate.id === state.air.hqDropId);
    if (!hq) {
      state.air.hqDropId = null;
      return;
    }
    const base = (state.air.bases || []).find(candidate =>
      candidate.hex === hexId && candidate.side === state.engine.side);
    const sp = base ? 2 : 1;
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "AIR_HQ_SUPPLY",
          hqUnitId: hq.id,
          targetHex: hexId,
          sp,
        }),
      });
      syncEngineState(result.state);
      logCombatEvents(result.events || []);
      log(`${hq.name} 向 ${hexId} 投送 ${sp}SP。`);
      state.air.hqDropId = null;
      await renderAirPanel();
      updateCounts();
    } catch (error) {
      log(`空军 HQ 投送被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  async function executeAirHqMove(hexId) {
    if (!state.air.hqMoveId || state.actionBusy) return;
    const hq = state.air.airHqs.find(candidate => candidate.id === state.air.hqMoveId);
    if (!hq) {
      state.air.hqMoveId = null;
      return;
    }
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "MOVE_UNIT", unitId: hq.id, to: hexId }),
      });
      syncEngineState(result.state);
      logCombatEvents(result.events || []);
      log(`${hq.name} 移动至 ${hexId}。`);
      state.air.hqMoveId = null;
      await renderAirPanel();
      updateCounts();
    } catch (error) {
      log(`空军 HQ 移动被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  async function serviceAirbase(hex) {
    if (state.actionBusy) return;
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "SERVICE_AIRCRAFT", airbaseHex: hex }),
      });
      syncEngineState(result.state);
      logCombatEvents(result.events || []);
      const serviced = result.events?.find(event => event.type === "AIRCRAFT_SERVICED");
      log(`整备 ${hex}：${serviced?.unitIds?.length || 0} 架飞机转为活跃（1T）。`);
      await renderAirPanel();
    } catch (error) {
      log(`整备被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  function clearAirMode() {
    state.air.mode = null;
    state.air.buildMode = false;
    state.air.planMode = false;
    state.air.hqDropId = null;
    state.air.hqMoveId = null;
    state.air.cargoUnitIds.clear();
    const returnSelect = document.getElementById("airReturnBase");
    if (returnSelect) returnSelect.value = "";
    updateAirControls();
  }

  function selectAirMission(mode) {
    if (state.air.mode === mode) {
      clearAirMode();
      return;
    }
    if (!airMissionPhaseAllowed(mode)) {
      log(mode === "strike"
        ? "空中射击只能在战斗/反应/进击阶段的射击环节执行；移动阶段不能执行。"
        : `${AIR_MISSION_LABELS[mode] || mode}不能在${phaseLabel(state.engine.phase)}执行。`);
      return;
    }
    state.fortMode = null;
    state.airbaseDowngradeMode = false;
    state.barrageMode = false;
    state.air.mode = mode;
    state.air.buildMode = false;
    state.air.planMode = false;
    state.air.hqDropId = null;
    state.air.hqMoveId = null;
    state.air.cargoUnitIds.clear();
    if (!selectedActiveAirUnitIds().length) {
      log("先选择一架己方活跃飞机。");
    }
    updateAirControls();
    log(`空军任务：${AIR_MISSION_LABELS[mode]}。右键目标格执行。`);
  }

  async function executeAirMission(hexId) {
    if (!state.air.mode || state.actionBusy) return;
    const unitIds = selectedActiveAirUnitIds();
    if (!unitIds.length) {
      log("没有可执行任务的活跃飞机。");
      return;
    }
    const mission = state.air.mode;
    const carriesCargo = mission === "transport" || mission === "drop";
    const cargoSp = carriesCargo
      ? Number(document.getElementById("airCargoSp")?.value || state.air.cargoSp || 0)
      : 0;
    const cargoUnits = carriesCargo ? [...state.air.cargoUnitIds] : [];
    const returnBaseHex = mission === "transport"
      ? (document.getElementById("airReturnBase")?.value || "")
      : "";
    const params = new URLSearchParams({
      units: unitIds.join(","),
      mission,
      target: hexId,
      cargoSpT: String(Math.max(0, cargoSp)),
    });
    if (cargoUnits.length) params.set("cargoUnits", cargoUnits.join(","));
    if (returnBaseHex) params.set("returnBase", returnBaseHex);
    state.actionBusy = true;
    try {
      const preview = await fetchEngineJson(`/air-preview?${params.toString()}`);
      if (!preview.ok) {
        log(`空中任务不可执行：${preview.reason || "未知原因"}`);
        document.getElementById("airMissionHint").textContent = preview.reason || "";
        return;
      }
      log(`${AIR_MISSION_LABELS[mission]} → ${hexId} · 距离 ${preview.distance}/${preview.range} · 空射 ${preview.strength}`
        + `${preview.interceptorUnitId ? ` · 自动拦截 ${preview.interceptorUnitId}` : ""}`);
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "AIR_MISSION",
          missionType: mission,
          unitIds,
          targetHex: hexId,
          cargoSpT: Math.max(0, cargoSp),
          cargoUnitIds: cargoUnits,
          ...(returnBaseHex ? { returnBaseHex } : {}),
          lossPreference: unitIds,
        }),
      });
      syncEngineState(result.state);
      applyCombatOutcomeEvents(result.events || []);
      logCombatEvents(result.events || []);
      const resolved = result.events?.find(event => event.type === "AIR_MISSION_RESOLVED");
      if (resolved) log(`AIR_MISSION ${mission} → ${hexId}：${resolved.result}`);
      clearAirMode();
      await renderAirPanel();
      updateCounts();
      await refreshOverstack();
    } catch (error) {
      log(`空中任务被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  async function executeBuildAirstrip(hexId) {
    if (!state.air.buildMode || state.actionBusy) return;
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "BUILD_AIRSTRIP", hex: hexId }),
      });
      syncEngineState(result.state);
      log(`建造/升级空军设施 ${hexId} 完成。`);
      state.air.buildMode = false;
      await renderAirPanel();
    } catch (error) {
      log(`建造/升级基地被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  async function renderSupplyOverlay() {
    const requestToken = ++state.supplyRequest;
    gridSvg.querySelectorAll("polyline.supply-line, polyline.rail-supply").forEach(path => path.remove());
    gridSvg.querySelectorAll("polygon.supply-source").forEach(path => path.classList.remove("supply-source"));
    gridSvg.querySelectorAll("polygon.rail-station, polygon.rail-source").forEach(path => {
      path.classList.remove("rail-station", "rail-source");
    });
    clearSideClasses(gridSvg, "polygon.supply-source, polygon.rail-station, polygon.rail-source", "supply");
    if (!state.supplySide || !state.engine.connected) return;
    try {
      const result = await fetchEngineJson(`/supply?side=${encodeURIComponent(state.supplySide)}`);
      if (requestToken !== state.supplyRequest) return;
      const sideClass = `supply-${sideId(state.supplySide)}`;
      const drawnRailPaths = new Set();
      const addPolyline = (path, className) => {
        if (!Array.isArray(path) || path.length < 2) return;
        const key = `${className}:${sideClass}:${path.join(">")}`;
        if (drawnRailPaths.has(key)) return;
        const points = path
          .map(hexId => {
            const globalHex = dHexToGlobal(hexId);
            if (!globalHex) return null;
            const center = hexCenter(globalHex.col, globalHex.row);
            return `${center.x},${center.y}`;
          })
          .filter(Boolean)
          .join(" ");
        if (!points) return;
        drawnRailPaths.add(key);
        const line = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
        line.setAttribute("points", points);
        line.classList.add(className, sideClass);
        gridSvg.appendChild(line);
      };

      for (const detail of result.details || []) {
        if (!detail.supplied) continue;
        addPolyline(detail.path, "supply-line");
      }

      // Rail stations are themselves supply sources. Draw their rail route
      // separately so the source -> station portion of a supply network is
      // visible even when no unit currently traces through the whole route.
      for (const station of result.rail?.stations || []) {
        if (!station.valid) continue;
        addPolyline(station.path, "rail-supply");
        const polygon = polygonForHexId(station.hex);
        if (polygon) polygon.classList.add("rail-station", sideClass);
      }
      for (const source of result.rail?.sources || []) {
        if (!source.valid) continue;
        const polygon = polygonForHexId(source.hex);
        if (polygon) polygon.classList.add("rail-source", sideClass);
      }
      for (const source of result.sources || []) {
        if (!source.valid) continue;
        const polygon = polygonForHexId(source.hex);
        if (polygon) polygon.classList.add("supply-source", sideClass);
      }
    } catch (error) {
      if (requestToken === state.supplyRequest) log(`读取补给线失败：${error.message}`);
    }
  }

  async function renderSupplyRangeOverlay() {
    const requestToken = ++state.supplyRangeRequest;
    gridSvg.querySelectorAll("polygon.supply-range").forEach(path => {
      path.classList.remove("supply-range", "core");
    });
    clearSideClasses(gridSvg, "polygon.supply-range", "supply");
    if (!state.supplyRangeSide || !state.engine.connected) return;
    try {
      const result = await fetchEngineJson(`/supply-range?side=${encodeURIComponent(state.supplyRangeSide)}`);
      if (requestToken !== state.supplyRangeRequest) return;
      const sideClass = `supply-${sideId(state.supplyRangeSide)}`;
      const core = new Set(result.core || []);
      for (const hexId of result.hexes || []) {
        const polygon = polygonForHexId(hexId);
        if (!polygon) continue;
        polygon.classList.add("supply-range", sideClass);
        if (core.has(hexId)) polygon.classList.add("core");
      }
    } catch (error) {
      if (requestToken === state.supplyRangeRequest) log(`读取抽象补给范围失败：${error.message}`);
    }
  }

  function polygonForHexId(hexId) {
    const globalHex = dHexToGlobal(hexId);
    if (!globalHex) return null;
    return gridSvg.querySelector(`polygon[data-key="${globalHex.col}:${globalHex.row}"]`);
  }

  async function renderLegalMoves() {
    clearLegalHighlights();
    state.reach = { entries: [], byId: new Map(), overrunTargets: new Set(), unitIds: [] };
    if (!state.selected || !state.engine.connected) return;
    if (!["movement", "reaction", "exploit"].includes(state.engine.phase)) return;
    if (!state.moveMode) return;
    const unitIds = selectionMovableUnitIds();
    if (!unitIds.length) return;
    const requestToken = ++state.legalRequest;
    try {
      const result = await fetchEngineJson(`/reachable?units=${encodeURIComponent(unitIds.join(","))}`);
      if (state.legalRequest !== requestToken) return;
      const entries = result.hexes || [];
      const byId = new Map(entries.map(entry => [entry.hex, entry]));
      const overrunTargets = new Set(result.overrunTargets || []);
      state.reach = { entries, byId, overrunTargets, unitIds };
      entries.forEach(entry => {
        const polygon = polygonForHexId(entry.hex);
        if (polygon) {
          polygon.classList.add("legal");
          polygon.dataset.cost = String(entry.cost);
        }
      });
      overrunTargets.forEach(hexId => {
        const polygon = polygonForHexId(hexId);
        if (polygon) polygon.classList.add("overrun-target");
      });
      if (!entries.length && !overrunTargets.size) {
        const label = selectionIsStack() ? "堆叠" : (state.selected.name || state.selected.factory);
        log(`${label} 在 ${state.selection.hexId} 没有可用移动范围。`);
      }
    } catch (error) {
      if (state.legalRequest === requestToken) {
        clearLegalHighlights();
        log(`读取移动范围失败：${error.message}`);
      }
    }
  }

  function renderAttackSelection() {
    gridSvg.querySelectorAll("polygon.attack-source").forEach(path => path.classList.remove("attack-source"));
    unitElements.forEach((element, unit) => {
      element.classList.toggle("attack-selected", state.attackSet.has(String(unit.id)));
    });
    for (const unitId of state.attackSet) {
      const engineUnit = state.engine.unitsById.get(unitId);
      if (!engineUnit?.hex) continue;
      const polygon = polygonForHexId(engineUnit.hex);
      if (polygon) polygon.classList.add("attack-source");
    }
    updateStackList();
  }

  function updateStackList() {
    const combatMode = isGroundAttackPhase();
    const rows = [];
    if (combatMode) {
      const seen = new Set();
      for (const unitId of state.attackSet) {
        const unit = state.units.find(candidate => String(candidate.id) === unitId);
        if (unit) {
          rows.push(unit);
          seen.add(unitId);
        }
      }
      if (state.selection.hexKey) {
        for (const unit of stackAtHexKey(state.selection.hexKey)) {
          if (!seen.has(String(unit.id))) rows.push(unit);
        }
      }
    } else if (state.selection.hexKey) {
      rows.push(...stackAtHexKey(state.selection.hexKey));
    }
    if (!rows.length) {
      stackList.textContent = combatMode ? "Shift+左键选择进攻单位。" : "无选中格。";
      stackList.classList.add("empty");
      return;
    }
    stackList.classList.remove("empty");
    stackList.innerHTML = "";
    rows.forEach(unit => {
      const id = String(unit.id);
      const picked = combatMode ? state.attackSet.has(id) : state.selection.picked.has(id);
      const row = document.createElement("div");
      row.className = "stack-item" + (picked ? (combatMode ? " attack-selected" : " selected") : "");
      row.dataset.id = id;
      const box = document.createElement("div");
      box.className = "pick-box";
      row.appendChild(box);
      const engineUnit = state.engine.unitsById.get(id);
      if (unit.image) {
        const image = document.createElement("img");
        image.alt = "";
        row.appendChild(image);
        applyUnitFace(image, unit, engineUnit);
      } else {
        const dot = document.createElement("div");
        dot.className = `dot ${sideClass(unit)}`;
        row.appendChild(dot);
      }
      const label = document.createElement("span");
      const maText = engineUnit
        ? engineUnit.type === "aircraft"
          ? ` · ${engineUnit.active ? "活跃" : "不活跃"} · 空射${engineUnit.airBarrage ?? 0}`
          : ` · MA${engineUnit.remainingMA}`
        : "";
      const lossText = engineUnit && engineUnit.stepLosses > 0 ? ` · 损${engineUnit.stepLosses}` : "";
      const supplyText = engineUnit && !engineUnit.supplied ? " · 断补" : "";
      label.textContent = `${unit.name || unit.factory}${maText}${lossText}${supplyText}`;
      row.appendChild(label);
      if (combatMode) {
        const tag = document.createElement("span");
        tag.className = "hex-tag";
        tag.textContent = globalToHexId(pointToHex(unit.x, unit.y));
        row.appendChild(tag);
      }
      row.addEventListener("click", () => toggleSidebarUnit(unit));
      stackList.appendChild(row);
    });
  }

  function toggleSidebarUnit(unit) {
    const id = String(unit.id);
    if (state.attackPrep) {
      state.attackPrep = null;
      renderAttackPrep();
    }
    if (isGroundAttackPhase()) {
      if (!state.engine.unitsById.has(id)) {
        log("该算子不在引擎剧本中，无法参战。");
        return;
      }
      if (state.attackSet.has(id)) state.attackSet.delete(id);
      else state.attackSet.add(id);
      state.selected = unit;
      if (state.selection.hexKey) state.selection.picked = new Set(state.attackSet);
      showSelectionPanel(unit);
      renderAttackSelection();
      applyStackVisuals();
      renderLegalMoves();
      log(`攻击选择：${state.attackSet.size} 个单位（右键敌方堆叠发起进攻）。`);
      return;
    }
    const key = hexKey(pointToHex(unit.x, unit.y));
    if (state.selection.hexKey !== key) {
      setSelectionFromStack(key, "all");
    }
    if (state.selection.picked.has(id)) state.selection.picked.delete(id);
    else state.selection.picked.add(id);
    if (!state.selection.picked.size) {
      clearSelection();
      return;
    }
    state.selected = unit;
    applySelectionHighlights();
    showSelectionPanel(unit);
    updateStackList();
    renderLegalMoves();
  }

  function applySelectionHighlights() {
    const picked = state.selection.picked;
    unitElements.forEach((element, candidate) => {
      element.classList.toggle("selected", picked.has(String(candidate.id)));
    });
    applyStackVisuals();
    updateAirControls();
  }

  function setSelectionFromStack(key, index) {
    const fullStack = stackAtHexKey(key);
    const friendly = friendlyStackAt(key);
    const pool = fullStack.length ? fullStack : friendly;
    if (!pool.length) {
      clearSelection();
      return;
    }
    const hex = pointToHex(pool[0].x, pool[0].y);
    const picked = new Set();
    let cycle = -1;
    if (index === "all") {
      const side = activeSideName();
      for (const unit of pool) {
        if (state.engine.unitsById.has(String(unit.id)) && (!side || unit.side === side)) {
          picked.add(String(unit.id));
        }
      }
      if (!picked.size) pool.forEach(unit => picked.add(String(unit.id)));
    } else if (typeof index === "number" && index >= 0 && pool[index]) {
      picked.add(String(pool[index].id));
      cycle = index;
    } else {
      pool.forEach(unit => picked.add(String(unit.id)));
    }
    state.selection = { hexKey: key, hexId: globalToHexId(hex), unitIds: pool, picked, cycle };
    const focus = cycle >= 0 ? pool[cycle] : pool[0];
    state.selected = focus;
    applySelectionHighlights();
    showSelectionPanel(focus);
    updateStackList();
    renderLegalMoves();
  }

  function showSelectionPanel(unit) {
    document.getElementById("selectionEmpty").classList.add("hidden");
    document.getElementById("selectionDetails").classList.remove("hidden");
    const combatMode = isGroundAttackPhase();
    const count = combatMode ? state.attackSet.size : state.selection.picked.size;
    const scopeLabel = count > 1 ? `【已选 ×${count}】` : "";
    document.getElementById("unitName").textContent = scopeLabel + (unit.name || unit.factory);
    document.getElementById("unitSide").textContent = unit.side;
    const engineUnit = state.engine.unitsById.get(String(unit.id));
    refreshSelectedEngineFields(engineUnit);
    const imageBox = document.getElementById("unitImageBox");
    imageBox.innerHTML = "";
    if (unit.image) {
      const image = document.createElement("img");
      image.alt = unit.name || "";
      imageBox.appendChild(image);
      applyUnitFace(image, unit, engineUnit);
    } else {
      imageBox.textContent = "无图像 trait";
    }
    const barrageButton = document.getElementById("barrageModeBtn");
    if (barrageButton) {
      const canBarrage = selectionBarrageUnitIds().length > 0;
      barrageButton.disabled = !canBarrage && !state.barrageMode;
      barrageButton.textContent = state.barrageMode ? "炮兵射击：选择目标" : "炮兵射击";
      barrageButton.classList.toggle("active", state.barrageMode);
      barrageButton.title = canBarrage
        ? "进入炮兵射击模式后，右键射程内的敌方堆叠。"
        : "当前选择中没有可在本阶段射击的炮兵。";
    }
    const breakoutButton = document.getElementById("breakoutBtn");
    if (breakoutButton) {
      const canBreakout = Boolean(engineUnit)
        && state.engine.phase === "movement"
        && !state.engine.pendingCombat
        && sideId(engineUnit.side) === sideId(state.engine.side)
        && !engineUnit.supplied
        && engineUnit.type !== "aircraft"
        && engineUnit.type !== "formation"
        && engineUnit.type !== "headquarters";
      breakoutButton.disabled = !canBreakout;
      breakoutButton.title = canBreakout
        ? "OCS 12.8e：移动阶段开始时、本阶段尚无友军移动时，断补战斗单位可尝试突围。"
        : "只有移动阶段开始、尚未移动且断补的己方战斗单位可以尝试突围。";
    }
    updateFortControls(engineUnit);
    updateEngineeringControls(engineUnit);
    renderTransportPanel(engineUnit);
    renderDumpActionPanel(engineUnit);
    updateAirControls();
  }

  function updateFortControls(engineUnit) {
    const buildButton = document.getElementById("buildFortBtn");
    const demolishButton = document.getElementById("demolishFortBtn");
    if (!buildButton || !demolishButton) return;
    const canWork = Boolean(engineUnit)
      && state.engine.phase === "movement"
      && !state.engine.pendingCombat
      && sideId(engineUnit.side) === sideId(state.engine.side)
      && !engineUnit.moved
      && engineUnit.mode === "combat"
      && (engineUnit.engineer || engineUnit.stackPoints <= 1);
    buildButton.disabled = !canWork;
    demolishButton.disabled = !canWork;
    buildButton.classList.toggle("active", state.fortMode === "build");
    demolishButton.classList.toggle("active", state.fortMode === "demolish");
    buildButton.textContent = state.fortMode === "build" ? "建造/升级工事：选择目标" : "建造/升级工事";
    demolishButton.textContent = state.fortMode === "demolish" ? "降级工事：选择目标" : "降级工事";
    buildButton.title = canWork
      ? "OCS 16.0b：右键工兵 2 格内目标格，或右键本单位所在格。消耗 2SP（8T）。"
      : "需要移动阶段、未移动、战斗模式的工兵，或 1RE 战斗单位。";
    demolishButton.title = canWork
      ? "OCS 16.0c：右键工兵 2 格内目标格，或右键本单位所在格；每次降 1 级且不耗 SP。"
      : "需要移动阶段、未移动、战斗模式的工兵，或 1RE 战斗单位。";
  }

  function toggleFortMode(mode) {
    if (!state.engine.connected || state.engine.phase !== "movement") {
      log("工事建造/降级只能在移动阶段进行。");
      return;
    }
    state.fortMode = state.fortMode === mode ? null : mode;
    if (state.fortMode) {
      state.barrageMode = false;
      state.airbaseDowngradeMode = false;
      state.air.mode = null;
      state.air.buildMode = false;
      log(state.fortMode === "build"
        ? "工事建造：右键工兵 2 格内目标格，或 1RE 战斗单位所在格（2SP / 8T）。"
        : "工事降级：右键工兵 2 格内目标格，或 1RE 战斗单位所在格。");
    }
    if (state.selected) showSelectionPanel(state.selected);
  }

  function updateEngineeringControls(engineUnit) {
    const railButton = document.getElementById("railRepairBtn");
    const airbaseButton = document.getElementById("downgradeAirbaseBtn");
    if (!railButton || !airbaseButton) return;
    const canWork = Boolean(engineUnit)
      && state.engine.phase === "movement"
      && !state.engine.pendingCombat
      && sideId(engineUnit.side) === sideId(state.engine.side)
      && !engineUnit.moved
      && engineUnit.mode === "combat"
      && engineUnit.hex;
    const canRepairRail = canWork
      && engineUnit.railRepair
      && state.engine.railGauge
      && state.engine.phaseStartHexes?.[engineUnit.id] !== engineUnit.hex;
    railButton.disabled = !canRepairRail;
    railButton.title = canRepairRail
      ? "OCS 13.3g：本阶段刚进入此格，且该格无未抵消的敌方 ZOC。"
      : "需要移动阶段、战斗模式、未移动的铁路修理单位，并在本阶段刚进入目标铁路格。";
    const canDowngrade = canWork
      && (engineUnit.engineer || engineUnit.stackPoints <= 1);
    airbaseButton.disabled = !canDowngrade;
    airbaseButton.classList.toggle("active", state.airbaseDowngradeMode);
    airbaseButton.textContent = state.airbaseDowngradeMode
      ? "降级空军基地：选择目标"
      : "降级空军基地";
    airbaseButton.title = canDowngrade
      ? "OCS 15.4：右键工兵 2 格内的友军空军基地，或本单位所在基地。"
      : "需要移动阶段、战斗模式、未移动的工兵或 1RE 战斗单位。";
  }

  async function repairRailWithSelected() {
    if (state.actionBusy || !state.selected) return;
    const engineUnit = state.engine.unitsById.get(String(state.selected.id));
    if (!engineUnit?.hex) return;
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "RAIL_REPAIR",
          unitId: String(engineUnit.id),
          hex: engineUnit.hex,
        }),
      });
      syncEngineState(result.state);
      logCombatEvents(result.events || []);
      log(`铁路轨距转换完成：${engineUnit.hex} → ${sideDisplayName(engineUnit.side)} 轨距。`);
      if (state.selected) showSelectionPanel(state.selected);
      await renderLegalMoves();
    } catch (error) {
      log(`铁路轨距转换被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  function toggleAirbaseDowngradeMode() {
    if (!state.engine.connected || state.engine.phase !== "movement") {
      log("空军基地降级只能在移动阶段进行。");
      return;
    }
    state.airbaseDowngradeMode = !state.airbaseDowngradeMode;
    if (state.airbaseDowngradeMode) {
      state.barrageMode = false;
      state.fortMode = null;
      state.air.mode = null;
      state.air.buildMode = false;
      log("空军基地降级：右键工兵 2 格内的友军空军基地，或本单位所在基地。");
    } else {
      log("已退出空军基地降级模式。");
    }
    if (state.selected) showSelectionPanel(state.selected);
  }

  async function executeAirbaseDowngrade(hexId) {
    if (state.actionBusy || !state.selected) return;
    const engineUnit = state.engine.unitsById.get(String(state.selected.id));
    if (!engineUnit) return;
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "DOWNGRADE_AIRBASE",
          hex: hexId,
          unitId: String(engineUnit.id),
        }),
      });
      state.airbaseDowngradeMode = false;
      syncEngineState(result.state);
      logCombatEvents(result.events || []);
      log(`空军基地已降级：${hexId}。`);
      if (state.selected) showSelectionPanel(state.selected);
    } catch (error) {
      log(`空军基地降级被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  async function executeFortAction(mode, hexId) {
    if (state.actionBusy) return;
    const engineUnit = state.selected
      ? state.engine.unitsById.get(String(state.selected.id))
      : null;
    if (!engineUnit) {
      log("先选中执行工程的工兵或 1RE 战斗单位。");
      return;
    }
    state.actionBusy = true;
    try {
      const action = mode === "build"
        ? { type: "BUILD_FORT", hex: hexId, unitId: String(engineUnit.id) }
        : { type: "DEMOLISH_FORT", hex: hexId, unitId: String(engineUnit.id) };
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(action),
      });
      syncEngineState(result.state);
      logCombatEvents(result.events || []);
      const changed = (result.events || []).find(event => event.type === "FORT_LEVEL_CHANGED");
      if (changed) {
        log(`${mode === "build" ? "建造/升级" : "降级"}工事 ${hexId}：${changed.fromLevel} → ${changed.toLevel}。`);
      }
      state.fortMode = null;
      updateFortControls(state.selected
        ? state.engine.unitsById.get(String(state.selected.id))
        : null);
      updateCounts();
      await refreshOverstack();
    } catch (error) {
      log(`工事行动被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  async function attemptBreakoutSelected() {
    if (state.actionBusy || !state.engine.connected || !state.selected) return;
    const unitId = String(state.selected.id);
    const engineUnit = state.engine.unitsById.get(unitId);
    if (!engineUnit) {
      log("该算子不在规则引擎中，无法突围。");
      return;
    }
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "BREAKOUT", unitId }),
      });
      syncEngineState(result.state);
      applyCombatOutcomeEvents(result.events || []);
      logCombatEvents(result.events || []);
      const resolved = (result.events || []).find(event => event.type === "BREAKOUT_RESOLVED");
      if (resolved) {
        log(resolved.success
          ? `突围成功：${unitId} 将在 T${resolved.returnTurn} 作为增援返回。`
          : `突围失败：${unitId} 被消灭（掷骰 ${resolved.roll}）。`);
      }
      if (!result.state.units.some(unit => String(unit.id) === unitId)) {
        clearSelection();
      } else if (state.selected) {
        showSelectionPanel(state.selected);
      }
    } catch (error) {
      log(`突围被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  function transportEquivalent(unit) {
    const re = Math.max(0, (unit.stackPoints || 0) - (unit.stepLosses || 0));
    if (!re) return 0;
    const movementType = unit.moveModeMovementType || unit.movementType || "leg";
    const ma = unit.moveModeMA ?? unit.movementAllowance ?? 0;
    return movementType === "leg" && ma >= 1 && ma <= 6 ? re / 2 : re;
  }

  function renderTransportPanel(engineUnit) {
    const panel = document.getElementById("transportPanel");
    const body = document.getElementById("transportBody");
    if (!panel || !body) return;
    panel.classList.add("hidden");
    body.replaceChildren();
    if (!engineUnit || (engineUnit.transportPoints ?? 0) <= 0) return;
    const capacity = engineUnit.transportPoints || 0;
    const cargoIds = Array.isArray(engineUnit.cargoUnitIds) ? engineUnit.cargoUnitIds : [];
    const cargoUnits = cargoIds
      .map(unitId => state.engine.unitsById.get(String(unitId)))
      .filter(Boolean);
    const usedRe = cargoUnits.reduce((sum, unit) => sum + transportEquivalent(unit), 0)
      + Math.max(0, engineUnit.cargoSpT || 0) / 4;
    const remainingRe = Math.max(0, capacity - usedRe);

    panel.classList.remove("hidden");
    const summary = document.createElement("div");
    summary.textContent = `运力 ${capacity} TP · 已载 ${usedRe.toFixed(2)} RE`
      + ` · 余 ${remainingRe.toFixed(2)} RE`
      + (engineUnit.cargoSpT ? ` · 车载 ${engineUnit.cargoSpT}T` : "");
    body.appendChild(summary);

    if (cargoUnits.length) {
      const list = document.createElement("div");
      list.textContent = `搭载单位：${cargoUnits.map(unit => `${unit.name}(${transportEquivalent(unit)}RE)`).join("、")}`;
      body.appendChild(list);
    }

    const buttons = document.createElement("div");
    buttons.className = "buttons";
    const selectedCargo = selectionUnitIds()
      .filter(unitId => unitId !== String(engineUnit.id))
      .map(unitId => state.engine.unitsById.get(unitId))
      .filter(unit => unit
        && unit.side === engineUnit.side
        && unit.hex === engineUnit.hex
        && !unit.carriedBy
        && unit.unitClass === "ground"
        && unit.type !== "formation"
        && unit.type !== "transport");
    const loadUnits = document.createElement("button");
    loadUnits.type = "button";
    loadUnits.textContent = "装载选中单位";
    loadUnits.disabled = !selectedCargo.length || state.actionBusy;
    loadUnits.title = selectedCargo.length
      ? "把右侧栏中同时选中的同格地面单位装上运输工具（OCS 13.2）。"
      : "先在右侧栏同时选中运输工具和要装载的同格单位。";
    loadUnits.addEventListener("click", () => void loadTransportCargo(engineUnit, selectedCargo));
    buttons.appendChild(loadUnits);

    const unload = document.createElement("button");
    unload.type = "button";
    unload.textContent = "全部卸载";
    unload.disabled = (!cargoUnits.length && !engineUnit.cargoSpT) || state.actionBusy;
    unload.addEventListener("click", () => void unloadTransportCargo(engineUnit));
    buttons.appendChild(unload);
    body.appendChild(buttons);

    const dumps = (state.dumps || []).filter(dump =>
      dump.side === engineUnit.side
      && dump.hex === engineUnit.hex
      && Number(dump.t) > 0,
    );
    if (!dumps.length) {
      const hint = document.createElement("div");
      hint.textContent = "同格没有可装载的己方 SP 堆。";
      body.appendChild(hint);
      return;
    }
    const maxLoadT = Math.max(0, Math.floor(remainingRe * 4 + 1e-9));
    for (const dump of dumps) {
      const button = document.createElement("button");
      button.type = "button";
      const amount = Math.min(Number(dump.t), maxLoadT);
      button.disabled = amount <= 0 || state.actionBusy;
      button.textContent = amount > 0 ? `装载 ${amount}T（${dump.hex}）` : "运力不足";
      button.addEventListener("click", () => void loadTransportSupply(engineUnit, dump.dumpId, amount));
      body.appendChild(button);
    }
  }

  function renderDumpActionPanel(engineUnit) {
    const panel = document.getElementById("dumpActionPanel");
    const body = document.getElementById("dumpActionBody");
    if (!panel || !body) return;
    panel.classList.add("hidden");
    body.replaceChildren();
    if (!engineUnit?.hex) return;
    if (!["movement", "reaction", "exploit"].includes(state.engine.phase)) return;
    const dumps = (state.dumps || []).filter(dump =>
      dump.side === engineUnit.side
      && dump.hex === engineUnit.hex
      && Number(dump.t) > 0,
    );
    if (!dumps.length) return;
    panel.classList.remove("hidden");
    for (const dump of dumps) {
      const attempted = (state.engine.dumpDestructionAttempts || []).some(record =>
        String(record.dumpId) === String(dump.id)
        && record.turn === state.engine.turn
        && record.phase === state.engine.phase);
      const row = document.createElement("div");
      const label = document.createElement("div");
      label.textContent = `${dump.hex} · ${dump.sp ?? Math.floor(dump.t / 4)}SP / ${dump.t}T`;
      row.appendChild(label);
      const controls = document.createElement("div");
      controls.className = "buttons";
      const amount = document.createElement("input");
      amount.type = "number";
      amount.min = "1";
      amount.max = String(dump.t);
      amount.step = "1";
      amount.value = String(dump.t);
      amount.disabled = attempted || state.actionBusy;
      amount.title = "选择本次尝试销毁的 T 数；掷骰后按百分比取整。";
      controls.appendChild(amount);
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = attempted ? "本阶段已尝试" : "掷骰销毁";
      button.disabled = attempted || state.actionBusy;
      button.addEventListener("click", () => {
        const tons = Math.max(1, Math.min(Number(dump.t), Math.trunc(Number(amount.value) || 0)));
        if (!window.confirm(`确认尝试销毁 ${dump.hex} 的 ${tons}T 补给？`)) return;
        void destroySupplyDump(dump.id, tons);
      });
      controls.appendChild(button);
      row.appendChild(controls);
      body.appendChild(row);
    }
  }

  async function destroySupplyDump(dumpId, tons) {
    if (state.actionBusy) return;
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "DESTROY_SUPPLY_DUMP", dumpId, t: tons }),
      });
      syncEngineState(result.state);
      logCombatEvents(result.events || []);
      const event = (result.events || []).find(candidate => candidate.type === "SUPPLY_DUMP_DESTROYED");
      if (event) {
        log(`补给堆销毁：掷 ${event.roll}（${event.percent}%），选定 ${event.attemptedT}T，销毁 ${event.destroyedT}T。`);
      }
      if (state.selected) showSelectionPanel(state.selected);
    } catch (error) {
      log(`补给堆销毁被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  async function loadTransportCargo(engineUnit, units) {
    if (!units.length || state.actionBusy) return;
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "LOAD_TRANSPORT",
          transportId: String(engineUnit.id),
          unitIds: units.map(unit => String(unit.id)),
        }),
      });
      syncEngineState(result.state);
      logCombatEvents(result.events || []);
      log(`装载 ${units.length} 个单位到 ${engineUnit.name}。`);
      renderTransportPanel(state.engine.unitsById.get(String(engineUnit.id)));
      updateCounts();
      await refreshOverstack();
    } catch (error) {
      log(`装载被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  async function loadTransportSupply(engineUnit, dumpId, amountT) {
    if (state.actionBusy || amountT <= 0) return;
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "LOAD_TRANSPORT",
          transportId: String(engineUnit.id),
          unitIds: [],
          spT: amountT,
          supplyDumpId: dumpId,
        }),
      });
      syncEngineState(result.state);
      logCombatEvents(result.events || []);
      log(`${engineUnit.name} 装载 ${amountT}T 补给。`);
      renderTransportPanel(state.engine.unitsById.get(String(engineUnit.id)));
      updateCounts();
    } catch (error) {
      log(`装载 SP 被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  async function unloadTransportCargo(engineUnit) {
    if (state.actionBusy) return;
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "UNLOAD_TRANSPORT", transportId: String(engineUnit.id) }),
      });
      syncEngineState(result.state);
      logCombatEvents(result.events || []);
      log(`${engineUnit.name} 已卸载全部货物。`);
      renderTransportPanel(state.engine.unitsById.get(String(engineUnit.id)));
      updateCounts();
      await refreshOverstack();
    } catch (error) {
      log(`卸载被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  async function renderSpSupplyPanel() {
    const panel = document.getElementById("spSupplyPanel");
    const body = document.getElementById("spSupplyBody");
    if (!panel || !body) return;
    const requestToken = ++state.spRequest;
    panel.classList.add("hidden");
    body.replaceChildren();
    if (!state.engine.connected || state.engine.phase !== "supply") return;
    if (!state.selected) return;
    const unitIds = selectionUnitIds();
    if (!unitIds.length) return;
    const engineUnits = unitIds
      .map(unitId => state.engine.unitsById.get(unitId))
      .filter(Boolean);
    const unsupplied = engineUnits.filter(unit => !unit.supplied && unit.type !== "formation");
    if (!unsupplied.length) return;
    const supplyUnitIds = unsupplied.map(unit => String(unit.id));
    try {
      const result = await fetchEngineJson(`/supply-options?units=${encodeURIComponent(supplyUnitIds.join(","))}`);
      if (requestToken !== state.spRequest || !result || !result.costT) return;
      panel.classList.remove("hidden");
      const availableT = Number.isFinite(result.availableT)
        ? result.availableT
        : (result.dumps || []).reduce((sum, dump) => sum + (dump.t || 0), 0);
      const summary = document.createElement("div");
      summary.textContent = `${result.hex} · 断补 ${unsupplied.length} 个单位 · ${result.re} RE → 需 ${result.costT}T（1T/2RE，向上取整）· 范围内 ${availableT}T`;
      body.appendChild(summary);
      if (!result.dumps?.length) {
        const none = document.createElement("div");
        none.textContent = "无可用 SP 堆：需在直接拖取 5MP 或 HQ 投递范围内。";
        body.appendChild(none);
        return;
      }
      if (!result.canPay) {
        const short = document.createElement("div");
        short.className = "bad";
        short.textContent = `范围内 SP 合计 ${availableT}T，不足以支付 ${result.costT}T；仍可从相邻格拖取，或先移动补给堆。`;
        body.appendChild(short);
      }
      for (const dump of result.dumps) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "sp-option";
        button.disabled = !result.canPay;
        const label = dump.t % 4 === 0 ? `${dump.t / 4} SP` : `${dump.t}T`;
        button.textContent = `吃 SP：${dump.hex} · ${label}（${dump.t}T）`;
        const detail = document.createElement("small");
        detail.textContent = ` · ${dump.via === "hq" ? "HQ 投递" : "直接拖取"} ${dump.reachCost}MP · 自动合并范围内 SP，合计消耗 ${result.costT}T`;
        button.appendChild(detail);
        button.addEventListener("click", () => eatSupplyWithDump(dump.dumpId, supplyUnitIds));
        body.appendChild(button);
      }
    } catch (error) {
      if (requestToken === state.spRequest) {
        panel.classList.remove("hidden");
        body.textContent = `读取 SP 补给选项失败：${error.message}`;
      }
    }
  }

  async function eatSupplyWithDump(dumpId, unitIds) {
    if (state.actionBusy || !state.engine.connected) return;
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "EAT_SUPPLY", unitIds, dumpId }),
      });
      syncEngineState(result.state);
      logCombatEvents(result.events || []);
      if (state.selected) showSelectionPanel(state.selected);
      log("具象补给完成：断补单位已吃 SP。");
    } catch (error) {
      log(`吃 SP 被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  function handleLeftPick(clientX, clientY, shiftKey) {
    if (state.attackPrep) {
      state.attackPrep = null;
      renderAttackPrep();
    }
    const rect = viewport.getBoundingClientRect();
    const worldX = (clientX - rect.left - state.x) / state.scale;
    const worldY = (clientY - rect.top - state.y) / state.scale;
    const hex = pointToHex(worldX, worldY);
    const center = hex.center;
    if (Math.hypot(worldX - center.x, worldY - center.y) > MAP.grid.dy / 2) {
      if (!shiftKey) clearSelection();
      return;
    }
    if (state.engine.pendingCombat) {
      tryPickRetreatHex(globalToHexId(hex));
      return;
    }
    if (state.engine.pendingTransportDisplacements?.length) {
      void chooseTransportDisplacement(globalToHexId(hex));
      return;
    }
    if (state.engine.pendingReinforcements?.length) {
      const pending = state.engine.pendingReinforcements[0];
      const hexId = globalToHexId(hex);
      if ((pending.candidateHexes || []).includes(hexId)) {
        void placePendingReinforcement(pending.id, hexId);
      } else {
        log(`先点击绿色高亮格放置 ${pending.reinforcementId}；${hexId} 不是可选抵达格。`);
      }
      return;
    }
    const key = hexKey(hex);
    const stack = stackAtHexKey(key);
    if (!stack.length) {
      if (!shiftKey) clearSelection();
      return;
    }
    if (shiftKey && isGroundAttackPhase()) {
      const friendly = friendlyStackAt(key);
      const target = friendly[0] || stack[0];
      const id = String(target.id);
      if (!state.engine.unitsById.has(id)) {
        log("该算子不在引擎剧本中，无法参战。");
        return;
      }
      if (state.attackSet.has(id)) state.attackSet.delete(id);
      else state.attackSet.add(id);
      const hex = pointToHex(target.x, target.y);
      state.selection = {
        hexKey: key,
        hexId: globalToHexId(hex),
        unitIds: stack,
        picked: new Set(state.attackSet),
        cycle: -1,
      };
      state.selected = target;
      showSelectionPanel(target);
      renderAttackSelection();
      applyStackVisuals();
      log(`攻击选择：${state.attackSet.size} 个单位（右键敌方堆叠发起进攻）。`);
      return;
    }
    if (state.selection.hexKey === key) {
      const size = state.selection.unitIds.length;
      const next = state.selection.cycle + 1;
      setSelectionFromStack(key, next >= size ? "all" : next);
    } else {
      setSelectionFromStack(key, "all");
    }
  }

  async function moveSelectionToHex(hexId) {
    if (!state.selected || state.actionBusy || !state.engine.connected) return;
    const unitIds = selectionMovableUnitIds();
    if (!unitIds.length) return;
    const entry = state.reach.byId.get(hexId);
    if (!entry) {
      log(`${hexId} 不在当前移动范围内。`);
      return;
    }
    const selectedEngineUnits = unitIds
      .map(unitId => state.engine.unitsById.get(String(unitId)))
      .filter(Boolean);
    const transportsWithCargo = selectedEngineUnits.filter(unit =>
      (unit.transportPoints ?? 0) > 0
      && ((unit.cargoUnitIds?.length ?? 0) > 0 || (unit.cargoSpT ?? 0) > 0),
    );
    if (transportsWithCargo.length && unitIds.length > 1) {
      log("运输工具载货时请单独选中它移动，货物会随车移动。");
      return;
    }
    state.actionBusy = true;
    try {
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(transportsWithCargo.length === 1
          ? { type: "MOVE_TRANSPORT", transportId: unitIds[0], to: hexId }
          : { type: "MOVE_STACK", unitIds, to: hexId }),
      });
      const moveEvent = result.events?.find(event => event.type === "MOVE_PATH");
      syncEngineState(result.state);
      const globalHex = dHexToGlobal(hexId);
      const center = globalHex ? hexCenter(globalHex.col, globalHex.row) : null;
      if (center) {
        for (const unit of state.selection.unitIds) {
          if (!unitIds.includes(String(unit.id))) continue;
          unit.x = center.x;
          unit.y = center.y;
          const element = unitElements.get(unit);
          if (element) {
            element.style.left = `${unit.x}px`;
            element.style.top = `${unit.y}px`;
          }
        }
      }
      applyStackVisuals();
      const costs = moveEvent ? Object.entries(moveEvent.totalCosts).map(([id, cost]) => `${id} -${cost}`).join(" · ") : "";
      log(`MOVE_PATH ${state.selection.hexId} → ${hexId}（${unitIds.length} 单位 · ${costs}）`);
      const stoppedIds = unitIds.filter(id => state.engine.unitsById.get(String(id))?.zocStopped);
      if (stoppedIds.length) {
        log(`进入未抵消的敌方 ZOC：${stoppedIds.length} 个卡车 MP 单位停止移动（仍可发起突袭）。`);
      }
      state.selection.hexId = hexId;
      state.selection.hexKey = globalHex ? `${globalHex.col}:${globalHex.row}` : state.selection.hexKey;
      showSelectionPanel(state.selected);
      updateStackList();
      await renderLegalMoves();
      refreshOverstack();
    } catch (error) {
      log(`移动被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
    }
  }

  async function overrunWithSelection(defenderHex, options = {}) {
    if (!state.selected || state.actionBusy || !state.engine.connected) return;
    const unitIds = options.attackerUnitIds || selectionUnitIds();
    if (!unitIds.length) return;
    state.actionBusy = true;
    try {
      const action = {
        type: "OVERRUN",
        attackerUnitIds: unitIds,
        defenderHex,
      };
      if (options.attackerRatingUnitId) action.attackerRatingUnitId = options.attackerRatingUnitId;
      if (options.defenderRatingUnitId) action.defenderRatingUnitId = options.defenderRatingUnitId;
      if (options.attackerSupplyDumpId) action.attackerSupplyDumpId = options.attackerSupplyDumpId;
      if (options.defenderSupplyDumpId) action.defenderSupplyDumpId = options.defenderSupplyDumpId;
      if (options.attackerSupplyAllocations?.length) action.attackerSupplyAllocations = options.attackerSupplyAllocations;
      if (options.defenderSupplyAllocations?.length) action.defenderSupplyAllocations = options.defenderSupplyAllocations;
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(action),
      });
      syncEngineState(result.state);
      const removedIds = new Set((result.events || [])
        .filter(event => event.type === "UNIT_REMOVED")
        .map(event => String(event.unitId)));
      removeEngineUnits([...removedIds]);
      const declared = result.events?.find(event => event.type === "OVERRUN_DECLARED");
      if (declared) log(`OVERRUN → ${defenderHex}：攻 ${declared.attackerStrength} vs 防 ${declared.defenderStrength}`);
      logCombatEvents(result.events || []);
      const advance = result.events?.find(event => event.type === "OVERRUN_ADVANCE");
      const finalHex = advance ? advance.to : (result.state.units.find(unit => unit.id === unitIds[0])?.hex ?? state.selection.hexId);
      const globalHex = dHexToGlobal(finalHex);
      const center = globalHex ? hexCenter(globalHex.col, globalHex.row) : null;
      const survivors = state.selection.unitIds.filter(unit => !removedIds.has(String(unit.id)));
      if (center) {
        for (const unit of survivors) {
          const engineUnit = state.engine.unitsById.get(String(unit.id));
          if (!engineUnit || engineUnit.hex !== finalHex) continue;
          unit.x = center.x;
          unit.y = center.y;
          const element = unitElements.get(unit);
          if (element) {
            element.style.left = `${unit.x}px`;
            element.style.top = `${unit.y}px`;
          }
        }
      }
      if (advance) log(`OVERRUN_ADVANCE ${advance.from} → ${advance.to}（守方清空，免费进入）`);
      state.selection.unitIds = survivors;
      state.selection.picked = new Set(survivors.map(unit => String(unit.id)));
      state.selection.cycle = -1;
      if (!survivors.length) {
        clearSelection();
      } else {
        state.selected = survivors[0];
        state.selection.hexId = finalHex;
        state.selection.hexKey = globalHex ? `${globalHex.col}:${globalHex.row}` : state.selection.hexKey;
        applySelectionHighlights();
        showSelectionPanel(state.selected);
        updateStackList();
        await renderLegalMoves();
      }
      applyStackVisuals();
      await refreshCombats();
      refreshOverstack();
      updateCounts();
    } catch (error) {
      log(`突袭被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
    }
  }

  async function declareAttackOn(defenderHex, options = {}) {
    if (state.actionBusy || !state.engine.connected) return;
    if (state.engine.pendingCombat) {
      log("先处理右侧栏中的待选战果，再发起新的进攻。");
      return;
    }
    const attackerUnitIds = options.attackerUnitIds || [...state.attackSet];
    if (!attackerUnitIds.length) {
      log("先按住 Shift 左键选择进攻单位，再右键敌方堆叠。");
      return;
    }
    state.actionBusy = true;
    try {
      const action = {
        type: "ATTACK",
        attackerUnitIds,
        defenderHex,
      };
      if (options.attackerRatingUnitId) action.attackerRatingUnitId = options.attackerRatingUnitId;
      if (options.defenderRatingUnitId) action.defenderRatingUnitId = options.defenderRatingUnitId;
      if (options.attackerSupplyDumpId) action.attackerSupplyDumpId = options.attackerSupplyDumpId;
      if (options.defenderSupplyDumpId) action.defenderSupplyDumpId = options.defenderSupplyDumpId;
      if (options.attackerSupplyAllocations?.length) action.attackerSupplyAllocations = options.attackerSupplyAllocations;
      if (options.defenderSupplyAllocations?.length) action.defenderSupplyAllocations = options.defenderSupplyAllocations;
      const result = await fetchEngineJson("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(action),
      });
      syncEngineState(result.state);
      applyCombatOutcomeEvents(result.events || []);
      state.combats = result.state.combats || [];
      logCombatEvents(result.events || []);
      state.attackSet.clear();
      renderAttackSelection();
      renderCombats();
      renderCombatChoice();
      if (state.engine.pendingCombat) {
        log(`战斗 ${state.engine.pendingCombat.combatId} 已结算，请在右侧栏选择战果、撤退方向或推进。`);
      } else {
        log(`已即时结算对 ${defenderHex} 的进攻（${attackerUnitIds.length} 个单位）。`);
      }
      updateCounts();
      await refreshOverstack();
    } catch (error) {
      log(`进攻被规则引擎拒绝：${error.message}`);
    } finally {
      state.actionBusy = false;
      updateEngineStatus();
    }
  }

  function handleRightClick(clientX, clientY) {
    if (!state.engine.connected) return;
    if (state.engine.pendingCombat) {
      log("先处理右侧栏中的待选战果。");
      return;
    }
    if (state.engine.pendingTransportDisplacements?.length) {
      log("先点击蓝色虚线格选择运输余部的移动方向。");
      return;
    }
    if (state.engine.pendingReinforcements?.length) {
      log("先点击绿色高亮格放置待抵达增援。");
      return;
    }
    const rect = viewport.getBoundingClientRect();
    const worldX = (clientX - rect.left - state.x) / state.scale;
    const worldY = (clientY - rect.top - state.y) / state.scale;
    const hex = pointToHex(worldX, worldY);
    if (Math.hypot(worldX - hex.center.x, worldY - hex.center.y) > MAP.grid.dy / 2) return;
    const hexId = globalToHexId(hex);
    const enemyHere = stackAtHexKey(hexKey(hex)).some(unit => {
      const side = activeSideName();
      return side
        && state.engine.unitsById.has(String(unit.id))
        && sideId(unit.side) !== side;
    });
    const phase = state.engine.phase;
    const clickedStack = stackAtHexKey(hexKey(hex));
    const activeSide = activeSideName();
    const friendlyHere = clickedStack.some(unit =>
      activeSide
      && state.engine.unitsById.has(String(unit.id))
      && sideId(unit.side) === activeSide);
    const selectedId = state.selected ? String(state.selected.id) : null;
    const clickedSelected = selectedId && clickedStack.some(unit => String(unit.id) === selectedId);

    if (state.air.planMode) {
      void executeAirdropPlan(hexId);
      return;
    }
    if (state.air.hqMoveId) {
      void executeAirHqMove(hexId);
      return;
    }
    if (state.air.hqDropId) {
      void executeAirHqDrop(hexId);
      return;
    }
    if (state.air.buildMode) {
      void executeBuildAirstrip(hexId);
      return;
    }
    if (state.air.mode) {
      void executeAirMission(hexId);
      return;
    }

    if (state.fortMode) {
      void executeFortAction(state.fortMode, hexId);
      return;
    }

    if (state.airbaseDowngradeMode) {
      void executeAirbaseDowngrade(hexId);
      return;
    }

    if (state.barrageMode) {
      openBarragePrep(hexId);
      return;
    }

    if (phase === "combat") {
      if (enemyHere) openAttackPrep("regular", hexId);
      else if (state.attackSet.size > 0
        && !friendlyHere
        && state.engine.titleRules?.optionalRules?.attackEmptyHex) {
        openAttackPrep("regular", hexId);
      } else {
        log("战斗阶段：右键敌方堆叠发起进攻；启用 OCS 21.8 后也可右键空格攻击。");
      }
      return;
    }

    if (phase === "exploit"
      && (enemyHere
        || (!friendlyHere
          && state.attackSet.size > 0
          && state.engine.titleRules?.optionalRules?.attackEmptyHex))) {
      if (state.attackSet.size > 0) {
        openAttackPrep("regular", hexId);
      } else if (state.reach.overrunTargets.has(hexId)) {
        openAttackPrep("overrun", hexId);
      } else {
        log("进击阶段：Shift+左键选择进击模式/已释放预备单位后右键常规进攻；也可先选中单位右键敌方发起突袭。");
      }
      return;
    }

    const modeUnit = clickedSelected
      ? state.selected
      : clickedStack.find(unit => state.engine.unitsById.has(String(unit.id))) || state.selected;
    if (friendlyHere && !enemyHere) {
      if (!state.selected) {
        setSelectionFromStack(hexKey(hex), "all");
        if (modeUnit) openModeMenu(clientX, clientY, modeUnit);
        return;
      }
      if (clickedSelected) {
        openModeMenu(clientX, clientY, modeUnit);
        return;
      }
    }
    if (!state.selected) {
      log("先左键选中单位或堆叠。");
      return;
    }
    if (enemyHere) {
      if (phase === "reaction") {
        if (state.reach.overrunTargets.has(hexId)) openAttackPrep("overrun", hexId);
        else log("反应阶段只能由已释放预备单位发起突袭，不能进行常规地面战斗。");
        return;
      }
      if (phase === "movement") {
        if (state.reach.overrunTargets.has(hexId)) openAttackPrep("overrun", hexId);
        else log(`${hexId} 不可突袭（MA 不足、距离过远或地形限制）。`);
        return;
      }
      log(`${phaseLabel(phase)}不能发起这种进攻。`);
      return;
    }
    if (phase === "movement" || phase === "reaction" || phase === "exploit") moveSelectionToHex(hexId);
  }

  function updateSelectionAfterMove(unit) {
    if (state.selected !== unit) return;
    updateStackList();
    renderLegalMoves();
  }

  function toggleMoveMode() {
    state.moveMode = !state.moveMode;
    const button = document.getElementById("moveMode");
    button.textContent = `范围显示：${state.moveMode ? "开启" : "关闭"}`;
    button.classList.toggle("active", state.moveMode);
    if (state.moveMode) renderLegalMoves();
    else clearLegalHighlights();
  }

  function setScale(nextScale, anchorX, anchorY) {
    const beforeX = (anchorX - state.x) / state.scale;
    const beforeY = (anchorY - state.y) / state.scale;
    state.scale = clamp(nextScale, 0.06, 1.5);
    state.x = anchorX - beforeX * state.scale;
    state.y = anchorY - beforeY * state.scale;
    applyTransform();
  }

  function resetView() {
    state.scale = clamp(Math.min(viewport.clientWidth / 4200, viewport.clientHeight / 2800), 0.08, 0.5);
    state.x = viewport.clientWidth / 2 - 7700 * state.scale;
    state.y = viewport.clientHeight / 2 - 4650 * state.scale;
    applyTransform();
  }

  function setGridVisible(visible) {
    state.gridVisible = Boolean(visible);
    gridSvg.style.display = state.gridVisible ? "" : "none";
    const button = document.getElementById("toggleGrid");
    if (button) {
      button.textContent = state.gridVisible ? "隐藏六角格" : "显示六角格";
      button.classList.toggle("active", state.gridVisible);
    }
  }

  function initInteraction() {
    viewport.addEventListener("pointerdown", event => {
      if (event.button !== 0) return;
      state.dragging = true;
      state.dragStart = { x: event.clientX, y: event.clientY, worldX: state.x, worldY: state.y, moved: 0 };
      viewport.classList.add("dragging");
      viewport.setPointerCapture(event.pointerId);
    });

    viewport.addEventListener("pointermove", event => {
      if (!state.dragging || !state.dragStart) return;
      const dx = event.clientX - state.dragStart.x;
      const dy = event.clientY - state.dragStart.y;
      state.dragStart.moved = Math.max(state.dragStart.moved, Math.hypot(dx, dy));
      state.x = state.dragStart.worldX + dx;
      state.y = state.dragStart.worldY + dy;
      applyTransform();
    });

    const endDrag = (event, allowPick = false) => {
      const shouldPick = allowPick && !state.suppressClick && state.dragStart?.moved <= 5;
      state.suppressClick = Boolean(state.dragStart?.moved > 5);
      state.dragging = false;
      state.dragStart = null;
      viewport.classList.remove("dragging");
      if (shouldPick) handleLeftPick(event.clientX, event.clientY, event.shiftKey);
      setTimeout(() => { state.suppressClick = false; }, 0);
    };
    viewport.addEventListener("pointerup", event => endDrag(event, true));
    viewport.addEventListener("pointercancel", event => endDrag(event, false));

    viewport.addEventListener("contextmenu", event => {
      event.preventDefault();
      if (state.suppressClick) return;
      handleRightClick(event.clientX, event.clientY);
    });

    viewport.addEventListener("wheel", event => {
      event.preventDefault();
      const rect = viewport.getBoundingClientRect();
      const factor = event.deltaY < 0 ? 1.14 : 1 / 1.14;
      setScale(state.scale * factor, event.clientX - rect.left, event.clientY - rect.top);
    }, { passive: false });

    document.getElementById("zoomIn").addEventListener("click", () => {
      setScale(state.scale * 1.2, viewport.clientWidth / 2, viewport.clientHeight / 2);
    });
    document.getElementById("zoomOut").addEventListener("click", () => {
      setScale(state.scale / 1.2, viewport.clientWidth / 2, viewport.clientHeight / 2);
    });
    document.getElementById("resetView").addEventListener("click", resetView);
    document.getElementById("moveMode").addEventListener("click", toggleMoveMode);
    document.getElementById("buildFortBtn")?.addEventListener("click", () => toggleFortMode("build"));
    document.getElementById("demolishFortBtn")?.addEventListener("click", () => toggleFortMode("demolish"));
    document.getElementById("railRepairBtn")?.addEventListener("click", repairRailWithSelected);
    document.getElementById("downgradeAirbaseBtn")?.addEventListener("click", toggleAirbaseDowngradeMode);
    document.getElementById("barrageModeBtn")?.addEventListener("click", () => {
      if (!state.barrageMode && !selectionBarrageUnitIds().length) {
        log("当前选择中没有可在本阶段射击的炮兵。");
        return;
      }
      state.barrageMode = !state.barrageMode;
      state.barragePrep = null;
      state.barrageRequest += 1;
      if (state.barrageMode) {
        state.fortMode = null;
        state.airbaseDowngradeMode = false;
      }
      renderBarragePrep();
      if (state.selected) showSelectionPanel(state.selected);
      log(state.barrageMode
        ? "炮兵射击模式：右键射程内的敌方堆叠；射击消耗所选 SP 堆的战斗补给。"
        : "已退出炮兵射击模式。");
    });
    document.getElementById("confirmBarrage")?.addEventListener("click", confirmBarrage);
    document.getElementById("cancelBarrage")?.addEventListener("click", cancelBarragePrep);
    document.getElementById("barrageTargetType")?.addEventListener("change", event => {
      if (!state.barragePrep) return;
      state.barragePrep.targetType = event.target.value || "combat";
      state.barragePrep.preview = null;
      state.barragePrep.error = null;
      renderBarragePrep();
      void loadBarragePreview();
    });
    document.getElementById("selectAllStack")?.addEventListener("click", () => {
      if (isGroundAttackPhase()) {
        const key = state.selection.hexKey;
        if (!key) return;
        for (const unit of friendlyStackAt(key)) state.attackSet.add(String(unit.id));
        state.selection.picked = new Set(state.attackSet);
        renderAttackSelection();
        if (state.selected) showSelectionPanel(state.selected);
        log(`攻击选择：${state.attackSet.size} 个单位（右键敌方堆叠发起进攻）。`);
        return;
      }
      if (state.selection.hexKey) setSelectionFromStack(state.selection.hexKey, "all");
    });
    document.getElementById("hexReserveBtn")?.addEventListener("click", () => {
      void reserveWholeHex();
    });
    document.getElementById("clearSelectionBtn")?.addEventListener("click", () => {
      if (isGroundAttackPhase() && state.attackSet.size) {
        state.attackSet.clear();
        renderAttackSelection();
        log("已清空攻击选择。");
        return;
      }
      clearSelection();
    });
    document.getElementById("toggleGrid").addEventListener("click", () => {
      setGridVisible(!state.gridVisible);
    });
    document.getElementById("toggleZoc")?.addEventListener("click", event => {
      state.zocSide = cycleSideSelection(state.zocSide);
      const button = event.currentTarget;
      button.textContent = state.zocSide ? `ZOC：${sideDisplayName(state.zocSide)}` : "ZOC：关闭";
      paintSideButton(button, state.zocSide, "zoc");
      void renderZocOverlay();
    });
    document.getElementById("toggleSupply")?.addEventListener("click", event => {
      state.supplySide = cycleSideSelection(state.supplySide);
      const button = event.currentTarget;
      button.textContent = state.supplySide
        ? `补给线：${sideDisplayName(state.supplySide)}`
        : "补给线：关闭";
      paintSideButton(button, state.supplySide, "supply");
      void renderSupplyOverlay();
    });
    document.getElementById("toggleSupplyRange")?.addEventListener("click", event => {
      state.supplyRangeSide = cycleSideSelection(state.supplyRangeSide);
      const button = event.currentTarget;
      button.textContent = state.supplyRangeSide
        ? `抽象补给范围：${sideDisplayName(state.supplyRangeSide)}`
        : "抽象补给范围：关闭";
      paintSideButton(button, state.supplyRangeSide, "supply");
      void renderSupplyRangeOverlay();
    });
    document.getElementById("toggleDumps")?.addEventListener("click", event => {
      state.dumpsVisible = !state.dumpsVisible;
      const button = event.currentTarget;
      button.textContent = state.dumpsVisible ? "SP 堆：显示" : "SP 堆：隐藏";
      button.classList.toggle("active", state.dumpsVisible);
      if (dumpsLayer) dumpsLayer.style.display = state.dumpsVisible ? "" : "none";
    });

    window.addEventListener("resize", applyTransform);
    document.addEventListener("pointerdown", event => {
      const menu = document.getElementById("modeMenu");
      if (menu && !menu.classList.contains("hidden") && !menu.contains(event.target)) hideModeMenu();
      const popover = document.getElementById("dumpAllocPopover");
      if (popover
        && !popover.classList.contains("hidden")
        && !popover.contains(event.target)
        && !event.target.closest?.(".dump")) {
        closeDumpAllocationPopover();
      }
    });
    document.addEventListener("keydown", event => {
      if (event.key === "Escape") hideModeMenu();
    });
  }

  function readStorageJson(key, fallback) {
    try {
      const raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function writeStorageJson(key, value) {
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
    } catch (error) {
      throw new Error(`无法写入浏览器本地存储：${error.message}`);
    }
  }

  function readSettings() {
    const saved = readStorageJson(SETTINGS_STORAGE_KEY, {});
    return {
      showGrid: saved?.showGrid !== false,
      confirmEndPhase: Boolean(saved?.confirmEndPhase),
      autoSave: Boolean(saved?.autoSave),
    };
  }

  function readSaves() {
    const saved = readStorageJson(SAVES_STORAGE_KEY, []);
    if (!Array.isArray(saved)) return [];
    return saved
      .filter(save => save
        && typeof save.id === "string"
        && save.state
        && Array.isArray(save.state.units))
      .sort((left, right) => {
        const leftTime = Date.parse(left.savedAt || "") || 0;
        const rightTime = Date.parse(right.savedAt || "") || 0;
        return rightTime - leftTime;
      });
  }

  function readLastSessionId() {
    try {
      return window.localStorage.getItem(LAST_SESSION_STORAGE_KEY) || "";
    } catch {
      return "";
    }
  }

  function writeLastSessionId(id) {
    try {
      if (id) window.localStorage.setItem(LAST_SESSION_STORAGE_KEY, id);
      else window.localStorage.removeItem(LAST_SESSION_STORAGE_KEY);
    } catch {
      // A failed "continue" pointer does not invalidate an otherwise saved game.
    }
  }

  function formatSavedAt(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "未知时间";
    return date.toLocaleString("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  }

  let startErrorTimer = 0;

  function showStartError(message) {
    const element = document.getElementById("startError");
    if (!element) return;
    window.clearTimeout(startErrorTimer);
    element.textContent = message;
    element.classList.remove("hidden");
    startErrorTimer = window.setTimeout(() => {
      element.classList.add("hidden");
      element.textContent = "";
    }, 8000);
  }

  function clearStartError() {
    const element = document.getElementById("startError");
    if (!element) return;
    window.clearTimeout(startErrorTimer);
    element.textContent = "";
    element.classList.add("hidden");
  }

  function showStartMenu() {
    const menu = document.getElementById("startMenu");
    if (!menu) return;
    menu.classList.remove("hidden");
    document.body.classList.add("menu-open");
    const saves = readSaves();
    const lastId = readLastSessionId();
    const canContinue = state.session.active || saves.some(save => save.id === lastId);
    document.getElementById("menuContinue")?.classList.toggle("hidden", !canContinue);
    showStartScreen("home");
  }

  function hideStartMenu() {
    document.getElementById("startMenu")?.classList.add("hidden");
    document.body.classList.remove("menu-open");
    clearStartError();
  }

  function showStartScreen(name) {
    const screens = {
      home: document.getElementById("startHome"),
      new: document.getElementById("startNew"),
      load: document.getElementById("startLoad"),
      settings: document.getElementById("startSettings"),
    };
    for (const [key, element] of Object.entries(screens)) {
      element?.classList.toggle("hidden", key !== name);
    }
    clearStartError();
    if (name === "new") {
      if (scenariosCache) renderScenarioList();
      else void loadScenarios();
    } else if (name === "load") {
      renderSaveList(document.getElementById("saveList"));
    } else if (name === "settings") {
      const settings = state.settings;
      document.getElementById("settingShowGrid").checked = settings.showGrid;
      document.getElementById("settingConfirmEndPhase").checked = settings.confirmEndPhase;
      document.getElementById("settingAutoSave").checked = settings.autoSave;
    }
  }

  async function loadScenarios() {
    const list = document.getElementById("scenarioList");
    if (!list) return;
    list.classList.add("empty");
    list.textContent = "正在读取剧本…";
    try {
      const result = await fetchEngineJson("/scenarios");
      scenariosCache = Array.isArray(result.scenarios) ? result.scenarios : [];
      renderScenarioList();
    } catch (error) {
      scenariosCache = [];
      list.textContent = `读取剧本失败：${error.message}`;
      document.getElementById("startGameBtn").disabled = true;
      showStartError("无法连接规则引擎。请确认本地引擎已经启动。");
    }
  }

  function scenarioArtCount(scenario) {
    if (scenario.webUnits) return Number(scenario.units) || 0;
    return (scenario.setupUnitIds || [])
      .filter(id => gameplayDomIds.has(String(id)))
      .length;
  }

  function renderScenarioList() {
    const list = document.getElementById("scenarioList");
    const startButton = document.getElementById("startGameBtn");
    if (!list || !startButton) return;
    list.replaceChildren();
    list.classList.remove("empty");
    if (!scenariosCache?.length) {
      list.classList.add("empty");
      list.textContent = "没有找到可用剧本。";
      startButton.disabled = true;
      return;
    }

    const options = scenariosCache.map(scenario => ({
      scenario,
      artCount: scenarioArtCount(scenario),
      available: Boolean(scenario.webUnits) || scenarioArtCount(scenario) > 0,
    }));
    if (!options.some(option => option.scenario.id === selectedScenarioId && option.available)) {
      selectedScenarioId = options.find(option => option.available)?.scenario.id || null;
    }

    for (const option of options) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "scenario-option";
      button.dataset.scenarioId = option.scenario.id;
      button.disabled = !option.available;
      button.classList.toggle("active", option.scenario.id === selectedScenarioId);

      const title = document.createElement("strong");
      title.textContent = option.scenario.title;
      button.appendChild(title);

      const detail = document.createElement("span");
      detail.textContent = option.scenario.description
        || `${option.scenario.units} 个初始算子 · ${option.scenario.mapId}`;
      button.appendChild(detail);

      const art = document.createElement("em");
      art.textContent = option.available
        ? option.scenario.webUnits
          ? `${option.scenario.units} 个算图（按需加载）`
          : `${option.artCount}/${option.scenario.units} 个算图`
        : "暂无算图，当前版本不可用";
      button.appendChild(art);

      button.addEventListener("click", () => {
        if (!option.available || startBusy) return;
        selectedScenarioId = option.scenario.id;
        for (const candidate of list.querySelectorAll(".scenario-option")) {
          candidate.classList.toggle("active", candidate.dataset.scenarioId === selectedScenarioId);
        }
        startButton.disabled = false;
      });
      list.appendChild(button);
    }
    startButton.disabled = !selectedScenarioId || startBusy;
  }

  async function startNewGame() {
    if (startBusy || !selectedScenarioId) return;
    const button = document.getElementById("startGameBtn");
    startBusy = true;
    button.disabled = true;
    button.textContent = "正在创建…";
    clearStartError();
    try {
      const result = await fetchEngineJson("/new", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scenarioId: selectedScenarioId }),
        retries: 2,
        retryDelay: 900,
        timeout: 120000,
      });
      await enterSessionResult(result, {
        mode: "solo",
        setupUnitIds: result.scenario?.setupUnitIds || [],
        message: `新游戏：${result.scenario?.title || selectedScenarioId}`,
      });
    } catch (error) {
      showStartError(`创建游戏失败：${error.message}`);
    } finally {
      startBusy = false;
      button.textContent = "开始游戏";
      button.disabled = !selectedScenarioId;
    }
  }

  function renderSaveList(container) {
    if (!container) return;
    const saves = readSaves();
    container.replaceChildren();
    container.classList.toggle("empty", saves.length === 0);
    if (!saves.length) {
      container.textContent = "暂无本地存档。";
      return;
    }

    for (const save of saves) {
      const row = document.createElement("div");
      row.className = "save-row";
      row.dataset.saveId = save.id;

      const main = document.createElement("div");
      main.className = "save-row-main";
      const name = document.createElement("strong");
      name.textContent = save.name || "未命名存档";
      main.appendChild(name);
      const meta = document.createElement("span");
      meta.textContent = [
        save.scenarioTitle || save.scenarioId || "未知剧本",
        `T${save.turn ?? "?"}`,
        phaseLabel(save.phase),
        formatSavedAt(save.savedAt),
      ].filter(Boolean).join(" · ");
      main.appendChild(meta);
      row.appendChild(main);

      const load = document.createElement("button");
      load.type = "button";
      load.className = "save-load";
      load.textContent = "加载";
      load.addEventListener("click", () => void loadSavedGame(save));
      row.appendChild(load);

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "save-delete danger";
      remove.textContent = "删除";
      remove.addEventListener("click", () => {
        if (!window.confirm(`删除存档“${save.name || save.id}”？`)) return;
        try {
          const remaining = readSaves().filter(candidate => candidate.id !== save.id);
          writeStorageJson(SAVES_STORAGE_KEY, remaining);
          if (readLastSessionId() === save.id) writeLastSessionId("");
          renderSaveList(document.getElementById("saveList"));
          renderSaveList(document.getElementById("saveDialogList"));
          log(`已删除本地存档：${save.name || save.id}`);
        } catch (error) {
          showStartError(error.message);
        }
      });
      row.appendChild(remove);
      container.appendChild(row);
    }
  }

  function resetSessionUi() {
    clearSelection();
    state.attackSet.clear();
    state.combats = [];
    state.attackPrep = null;
    state.combatSupplyQuote = null;
    state.combatSupplyAllocations = { attacker: new Map(), defender: new Map() };
    state.combatChoice = createCombatChoiceState();
    state.retreatPickSide = null;
    state.barrageMode = false;
    state.barragePrep = null;
    state.air.mode = null;
    state.air.buildMode = false;
    state.air.planMode = false;
    state.air.hqDropId = null;
    state.air.hqMoveId = null;
    state.air.cargoUnitIds.clear();
    state.fuelByUnit = new Map();
    state.fuelHqById = new Map();
    state.engine.pendingCombat = null;
    state.engine.pendingTransportDisplacements = [];
    state.engine.pendingReinforcements = [];
    state.engine.barrages = [];
    state.dumps = [];
    renderCombats();
    renderCombatChoice();
    renderAttackPrep();
    renderBarragePrep();
    renderTransportDisplacement();
    renderReinforcementPanel();
  }

  function rebuildDomUnits(setupUnitIds, engineState) {
    const setupIds = new Set((setupUnitIds || []).map(String));
    const liveIds = new Set((engineState?.units || []).map(unit => String(unit.id)));
    const gameplay = rawMapUnits.filter(unit => !isStepLossMarker(unit) && !isSupplyMarker(unit));
    const displayUnits = gameplay.filter(unit => {
      if (unit.side === "Unknown") return true;
      if (!liveIds.has(String(unit.id))) return false;
      return setupIds.size ? setupIds.has(String(unit.id)) : true;
    });

    unitsLayer.replaceChildren();
    unitElements.clear();
    state.units = [];
    for (const source of displayUnits) {
      const origin = rawMapUnitPositions.get(String(source.id));
      const unit = {
        ...source,
        x: origin ? origin.x : source.x,
        y: origin ? origin.y : source.y,
      };
      snapUnitToHexCenter(unit);
      const element = createUnitElement(unit);
      unitElements.set(unit, element);
      unitsLayer.appendChild(element);
      state.units.push(unit);
      applyUnitFace(element.querySelector("img"), unit, null);
    }
    syncEngineUnitDom(engineState?.units || []);
    applyStackVisuals();
  }

  async function enterSessionResult(result, options = {}) {
    const engineState = result?.state;
    if (!engineState || !Array.isArray(engineState.units)) {
      throw new Error("引擎没有返回有效游戏状态。");
    }
    const scenario = result.scenario || {};
    const setupUnitIds = options.setupUnitIds || scenario.setupUnitIds || [];
    await ensureRawUnitsForScenario(scenario);
    await refreshMapMetadata();
    resetSessionUi();
    rebuildDomUnits(setupUnitIds, engineState);
    state.session = {
      active: true,
      mode: options.mode || "solo",
      scenarioId: engineState.scenarioId || scenario.id || null,
      scenarioTitle: scenario.title || engineState.scenarioId || null,
      setupUnitIds: [...setupUnitIds],
    };
    if (options.preserveLog !== true) logBox.replaceChildren();
    document.title = `autoOCS — ${state.session.scenarioTitle || "Solo"}`;
    document.getElementById("sessionTitle").textContent = scenario.title || state.session.scenarioTitle || "autoOCS";
    document.getElementById("sessionSubtitle").textContent =
      `${scenario.units ?? setupUnitIds.length} 个初始算子 · ${scenario.mapId || engineState.mapId}`;
    syncEngineState(engineState);
    setGridVisible(state.settings.showGrid);
    resetView();
    updateCounts();
    await refreshOverstack();
    await refreshCombats();
    hideStartMenu();
    closeSaveDialog();
    log(options.message || `已进入游戏：${state.session.scenarioTitle || state.session.scenarioId}`);
    log(`本地存档：点击“保存游戏”写入浏览器；可从主菜单“加载存档”恢复。`);
  }

  async function loadSavedGame(save) {
    if (!save || startBusy) return;
    startBusy = true;
    clearStartError();
    try {
      const result = await fetchEngineJson("/load", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: save.state }),
      });
      await enterSessionResult(result, {
        mode: save.mode || "solo",
        setupUnitIds: result.scenario?.setupUnitIds || [],
        message: `已加载存档：${save.name || save.id}`,
      });
      writeLastSessionId(save.id);
    } catch (error) {
      showStartError(`加载存档失败：${error.message}`);
    } finally {
      startBusy = false;
    }
  }

  function defaultSaveName() {
    const title = state.session.scenarioTitle || state.session.scenarioId || "autoOCS";
    const shortTitle = title.replace(/^TTW\s+SO\d+\s+/i, "").slice(0, 24);
    return `${shortTitle} T${state.engine.turn ?? "?"} ${phaseLabel(state.engine.phase)}`.slice(0, 40);
  }

  async function saveCurrentGame(name, options = {}) {
    if (saveBusy || !state.session.active) return null;
    saveBusy = true;
    try {
      const payload = await fetchEngineJson("/save");
      if (!payload?.state) throw new Error("引擎没有返回可保存的状态。");
      const now = new Date().toISOString();
      const auto = Boolean(options.auto);
      const save = {
        id: auto ? "auto-latest" : `save-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        version: 1,
        name: (name || defaultSaveName()).trim().slice(0, 40)
          || (auto ? "自动存档" : "未命名存档"),
        savedAt: now,
        scenarioId: payload.scenarioId || state.session.scenarioId,
        scenarioTitle: payload.scenarioTitle || state.session.scenarioTitle,
        turn: payload.state.turn,
        phase: payload.state.phase,
        side: payload.state.currentSide,
        mode: state.session.mode || "solo",
        state: payload.state,
      };
      const existing = readSaves().filter(candidate => !auto || candidate.id !== "auto-latest");
      const saves = [save, ...existing]
        .sort((left, right) => (Date.parse(right.savedAt) || 0) - (Date.parse(left.savedAt) || 0))
        .slice(0, MAX_SAVES);
      writeStorageJson(SAVES_STORAGE_KEY, saves);
      writeLastSessionId(save.id);
      renderSaveList(document.getElementById("saveList"));
      renderSaveList(document.getElementById("saveDialogList"));
      if (!options.silent) log(`已保存到本地：${save.name}`);
      else log(`自动存档：${save.name}`);
      return save;
    } catch (error) {
      log(`保存游戏失败：${error.message}`);
      if (!options.silent) showStartError(error.message);
      return null;
    } finally {
      saveBusy = false;
    }
  }

  function openSaveDialog() {
    if (!state.session.active) {
      log("尚未开始游戏，无法保存。");
      return;
    }
    const dialog = document.getElementById("saveDialog");
    const input = document.getElementById("saveName");
    input.value = defaultSaveName();
    renderSaveList(document.getElementById("saveDialogList"));
    dialog.classList.remove("hidden");
    input.focus();
    input.select();
  }

  function closeSaveDialog() {
    document.getElementById("saveDialog")?.classList.add("hidden");
  }

  async function confirmSaveGame() {
    const button = document.getElementById("confirmSave");
    button.disabled = true;
    button.textContent = "正在保存…";
    const save = await saveCurrentGame(document.getElementById("saveName").value);
    button.disabled = false;
    button.textContent = "保存到本地";
    if (save) {
      closeSaveDialog();
    }
  }

  async function continueLastGame() {
    if (state.session.active) {
      hideStartMenu();
      return;
    }
    const lastId = readLastSessionId();
    const save = readSaves().find(candidate => candidate.id === lastId);
    if (!save) {
      showStartError("没有可继续的本地存档，请使用“加载存档”。");
      return;
    }
    await loadSavedGame(save);
  }

  function applySettingsFromForm() {
    const settings = {
      showGrid: Boolean(document.getElementById("settingShowGrid").checked),
      confirmEndPhase: Boolean(document.getElementById("settingConfirmEndPhase").checked),
      autoSave: Boolean(document.getElementById("settingAutoSave").checked),
    };
    try {
      writeStorageJson(SETTINGS_STORAGE_KEY, settings);
      state.settings = settings;
      setGridVisible(settings.showGrid);
      const button = document.getElementById("applySettings");
      button.textContent = "已保存";
      window.setTimeout(() => { button.textContent = "保存设置"; }, 1200);
    } catch (error) {
      showStartError(error.message);
    }
  }

  function requestExit() {
    if (!window.confirm("退出当前游戏？请先保存进度。")) return;
    window.close();
    window.setTimeout(() => {
      showStartError("浏览器不允许网页直接关闭标签页，请手动关闭此标签页。");
    }, 250);
  }

  function initSessionUi() {
    for (const button of document.querySelectorAll("[data-menu-action]")) {
      button.addEventListener("click", () => {
        const action = button.dataset.menuAction;
        if (action === "new") showStartScreen("new");
        else if (action === "load") showStartScreen("load");
        else if (action === "settings") showStartScreen("settings");
        else if (action === "exit") requestExit();
      });
    }
    for (const button of document.querySelectorAll("[data-start-back]")) {
      button.addEventListener("click", () => showStartScreen("home"));
    }
    document.getElementById("menuContinue")?.addEventListener("click", () => void continueLastGame());
    document.getElementById("startGameBtn")?.addEventListener("click", () => void startNewGame());
    document.getElementById("applySettings")?.addEventListener("click", applySettingsFromForm);
    document.getElementById("saveGameBtn")?.addEventListener("click", openSaveDialog);
    document.getElementById("mainMenuBtn")?.addEventListener("click", showStartMenu);
    document.getElementById("confirmSave")?.addEventListener("click", () => void confirmSaveGame());
    document.getElementById("cancelSave")?.addEventListener("click", closeSaveDialog);
    document.getElementById("saveDialog")?.addEventListener("click", event => {
      if (event.target === event.currentTarget) closeSaveDialog();
    });
    document.addEventListener("keydown", event => {
      if (event.key === "Escape") closeSaveDialog();
    });
  }

  let assetWarningShown = false;
  function showMissingArtworkNotice() {
    if (assetWarningShown) return;
    assetWarningShown = true;
    const banner = document.createElement("div");
    banner.style.cssText = "position:fixed;left:50%;top:12px;transform:translateX(-50%);z-index:9999;"
      + "max-width:min(760px,calc(100vw - 32px));background:#2a1a1a;color:#f2dede;"
      + "border:1px solid #8b3a3a;border-radius:8px;padding:12px 16px;"
      + "font:13px/1.6 system-ui,'Segoe UI',sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.45)";
    banner.innerHTML = "<strong>未找到本地地图/算子素材。</strong>"
      + "本项目不附带官方素材，请运行 <code>tools/setup-assets.ps1</code> "
      + "导入你自有的 The Third Winter VASSAL 模块，然后刷新页面。";
    document.body.appendChild(banner);
  }

  function init() {
    mapImage.addEventListener("error", () => {
      log("地图图像加载失败：本项目不附带官方地图素材，请先运行 tools/setup-assets.ps1 导入自有的 VASSAL 模块。");
      showMissingArtworkNotice();
    });

    state.units.forEach(unit => {
      snapUnitToHexCenter(unit);
      const element = createUnitElement(unit);
      unitElements.set(unit, element);
      unitsLayer.appendChild(element);
    });
    applyStackVisuals();

    updateCounts();
    buildGrid();
    initInteraction();
    initSessionUi();
    setGridVisible(initialSettings.showGrid);
    resetView();
    if (AUTOSTART) hideStartMenu();
    else showStartMenu();
    initEngine();
    log(`导入 ${state.units.length} 个 Main Map 对象；${stepLossMarkers.length} 个 Step Loss 标记改为单位附属显示；${window.AUTOOCS_UNITS.length - rawMapUnits.length} 个离板/无坐标对象暂未渲染。`);
    log("左键选堆叠/再点循环选单位；右键移动或突袭；战斗阶段 Shift+左键多选后右键敌方进攻。");
  }

  init();
})();





