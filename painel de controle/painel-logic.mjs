export const PRINT_STATE = Object.freeze({
  pending: "pendente",
  processing: "processando",
  forwarded: "encaminhado",
  confirmed: "confirmado",
  failed: "falha",
  indeterminate: "indeterminado"
});

const CP860_HIGH = "\u00c7\u00fc\u00e9\u00e2\u00e3\u00e0\u00c1\u00e7\u00ea\u00ca\u00e8\u00cd\u00d4\u00ec\u00c3\u00c2\u00c9\u00c0\u00c8\u00f4\u00f5\u00f2\u00da\u00f9\u00cc\u00d5\u00dc\u00a2\u00a3\u00d9\u20a7\u00d3\u00e1\u00ed\u00f3\u00fa\u00f1\u00d1\u00aa\u00ba\u00bf\u00d2\u00ac\u00bd\u00bc\u00a1\u00ab\u00bb\u2591\u2592\u2593\u2502\u2524\u2561\u2562\u2556\u2555\u2563\u2551\u2557\u255d\u255c\u255b\u2510\u2514\u2534\u252c\u251c\u2500\u253c\u255e\u255f\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u2567\u2568\u2564\u2565\u2559\u2558\u2552\u2553\u256b\u256a\u2518\u250c\u2588\u2584\u258c\u2590\u2580\u03b1\u00df\u0393\u03c0\u03a3\u03c3\u00b5\u03c4\u03a6\u0398\u03a9\u03b4\u221e\u03c6\u03b5\u2229\u2261\u00b1\u2265\u2264\u2320\u2321\u00f7\u2248\u00b0\u2219\u00b7\u221a\u207f\u00b2\u25a0\u00a0";

const VALID_PRINT_STATES = new Set(Object.values(PRINT_STATE));

export function ordersPathForHostname(hostname) {
  return hostname === "pastel-do-chuas.pages.dev"
    || hostname.endsWith(".pastel-do-chuas.pages.dev")
    || ["localhost", "127.0.0.1"].includes(hostname)
    ? "pedidos_teste"
    : "pedidos";
}

export function encodeEscPosCp860(value) {
  const bytes = [];
  for (const character of String(value).normalize("NFC")) {
    const codePoint = character.codePointAt(0);
    if (codePoint <= 0x7f) {
      bytes.push(codePoint);
      continue;
    }
    const index = CP860_HIGH.indexOf(character);
    bytes.push(index < 0 ? 0x3f : index + 0x80);
  }
  return Uint8Array.from(bytes);
}

function wrapEscPosLine(value, columns) {
  const result = [];
  for (const segment of String(value).normalize("NFC").split(/\r\n?|\n/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    if (!words.length) {
      result.push("");
      continue;
    }

    let line = "";
    for (const word of words) {
      const characters = Array.from(word);
      while (characters.length > columns) {
        const part = characters.splice(0, columns).join("");
        if (line) {
          result.push(line);
          line = "";
        }
        result.push(part);
      }
      if (!characters.length) continue;
      const remaining = characters.join("");
      if (line && Array.from(`${line} ${remaining}`).length > columns) {
        result.push(line);
        line = remaining;
      } else {
        line = line ? `${line} ${remaining}` : remaining;
      }
    }
    if (line) result.push(line);
  }
  return result;
}

export function buildTomateEscPosReceipt(lines, {
  paperWidthMm = 80,
  printWidthMm = 72,
  marginMm = 3,
  cut = true
} = {}) {
  const paperWidth = Math.max(30, Math.min(80, Number(paperWidthMm) || 80));
  const printWidth = Math.max(24, Math.min(72, paperWidth, Number(printWidthMm) || Math.min(72, paperWidth - 8)));
  const margin = Math.max(0, Math.min(15, Number(marginMm) || 0));
  const dotsPerMm = 8;
  const paperDots = Math.round(paperWidth * dotsPerMm);
  const leftMarginDots = Math.min(Math.round(margin * dotsPerMm), paperDots - 1);
  const printableAreaDots = Math.round(printWidth * dotsPerMm);
  const printWidthDots = Math.max(1, Math.min(
    printableAreaDots - leftMarginDots * 2,
    paperDots - leftMarginDots
  ));
  const columns = Math.max(1, Math.floor(printWidthDots / 12));
  const bytes = [
    0x1b, 0x40,
    0x1b, 0x74, 0x03,
    0x1b, 0x33, 30,
    0x1d, 0x4c, leftMarginDots & 0xff, leftMarginDots >> 8,
    0x1d, 0x57, printWidthDots & 0xff, printWidthDots >> 8
  ];

  for (const line of lines) {
    const align = line.align === "center" ? 1 : line.align === "right" ? 2 : 0;
    bytes.push(0x1b, 0x61, align, 0x1b, 0x45, line.bold ? 1 : 0);
    for (const wrapped of wrapEscPosLine(line.text, columns)) {
      bytes.push(...encodeEscPosCp860(wrapped), 0x0a);
    }
  }

  bytes.push(0x1b, 0x45, 0, 0x1b, 0x61, 0, 0x0a, 0x0a, 0x0a);
  if (cut) bytes.push(0x1d, 0x56, 0x01);
  return Uint8Array.from(bytes);
}

function printAttempts(control) {
  const attempts = Array.isArray(control?.attempts)
    ? control.attempts
    : control?.attempts && typeof control.attempts === "object"
    ? Object.values(control.attempts)
    : [];
  return attempts.filter((attempt) => attempt && typeof attempt === "object");
}

function hasPossiblePrint(attempts) {
  return attempts.some(({ state }) =>
    state === PRINT_STATE.forwarded || state === PRINT_STATE.confirmed || state === PRINT_STATE.indeterminate
  );
}

export function requestBrowserPrint(browser) {
  if (typeof browser.print !== "function") {
    return { estado: PRINT_STATE.failed, detalhe: "Este navegador não disponibiliza a impressão." };
  }
  try {
    browser.print();
    return {
      estado: PRINT_STATE.forwarded,
      detalhe: "Impressão solicitada ao Chrome. A saída física deve ser verificada na impressora."
    };
  } catch {
    return {
      estado: PRINT_STATE.indeterminate,
      detalhe: "O navegador interrompeu a solicitação. Verifique a impressora antes de reimprimir."
    };
  }
}

export function normalizeOrderStatus(status) {
  const value = String(status || "pendente").toLowerCase();
  if (value === "novo" || value === "pendente") return "pendente";
  if (value === "confirmado") return "confirmado";
  if (value === "concluido" || value === "concluído") return "concluido";
  if (value === "cancelado" || value === "cancelada") return "cancelado";
  return value;
}

export function effectivePrintState(order) {
  const persistent = order?.impressaoControle?.state;
  if (VALID_PRINT_STATES.has(persistent)) return persistent;

  const legacy = String(order?.impressaoEstado || "").toLowerCase();
  if (legacy === "enviando") return PRINT_STATE.processing;
  if (legacy === "enviado") return PRINT_STATE.forwarded;
  if (legacy === "confirmado") return PRINT_STATE.confirmed;
  if (legacy === "falha") return PRINT_STATE.failed;
  if (legacy === "incerto") return PRINT_STATE.indeterminate;
  return order?.impresso === true ? PRINT_STATE.forwarded : PRINT_STATE.pending;
}

export function paymentIsReceived(order) {
  return order?.pagamentoControle?.recebido === true
    || order?.pagamentoRecebido === true
    || order?.pago === true;
}

export function claimPrintState(current, {
  attemptId,
  actorUid,
  deviceId,
  manual = false,
  now = Date.now()
}) {
  const state = VALID_PRINT_STATES.has(current?.state) ? current.state : PRINT_STATE.pending;
  if (state === PRINT_STATE.processing) return null;

  const attempts = printAttempts(current);
  if (!manual && hasPossiblePrint(attempts)) return null;
  const automaticAttempts = attempts.filter((attempt) => !attempt.manual).length;
  const eligible = state === PRINT_STATE.pending
    || (state === PRINT_STATE.failed && automaticAttempts < 2);
  if (!manual && !eligible) return null;

  const attempt = {
    id: attemptId,
    state: PRINT_STATE.processing,
    startedAt: now,
    actorUid: actorUid || "",
    deviceId,
    manual
  };
  return {
    ...(current || {}),
    state: PRINT_STATE.processing,
    activeAttemptId: attemptId,
    updatedAt: now,
    updatedBy: actorUid || "",
    deviceId,
    attempts: [...attempts, attempt]
  };
}

export function finishPrintState(current, attemptId, outcome, detail, {
  actorUid,
  deviceId,
  now = Date.now()
} = {}) {
  if (!VALID_PRINT_STATES.has(outcome) || outcome === PRINT_STATE.pending || outcome === PRINT_STATE.processing) {
    throw new TypeError("Invalid print outcome.");
  }
  if (current?.state !== PRINT_STATE.processing || current.activeAttemptId !== attemptId) return null;

  const attempts = printAttempts(current).map((attempt) =>
    attempt.id === attemptId
      ? { ...attempt, state: outcome, detail, finishedAt: now }
      : attempt
  );
  return {
    ...current,
    state: outcome,
    activeAttemptId: null,
    updatedAt: now,
    updatedBy: actorUid || current.updatedBy || "",
    deviceId: deviceId || current.deviceId || "",
    detail,
    attempts
  };
}

export function markStalePrintIndeterminate(current, now, timeoutMs) {
  if (current?.state !== PRINT_STATE.processing || !Number.isFinite(current.updatedAt)) return null;
  if (now - current.updatedAt < timeoutMs) return null;
  const activeAttemptId = current.activeAttemptId;
  const attempts = printAttempts(current).map((attempt) =>
    attempt.id === activeAttemptId
      ? { ...attempt, state: PRINT_STATE.indeterminate, detail: "O painel foi interrompido durante o encaminhamento.", finishedAt: now }
      : attempt
  );
  return {
    ...current,
    state: PRINT_STATE.indeterminate,
    activeAttemptId: null,
    updatedAt: now,
    detail: "Resultado indeterminado; verifique a impressora antes de reimprimir.",
    attempts
  };
}

export function markOrderPaymentReceived(order, actorUid, paidAt) {
  if (!order || paymentIsReceived(order)) return undefined;
  const history = Array.isArray(order.pagamentoHistorico)
    ? order.pagamentoHistorico
    : Object.values(order.pagamentoHistorico || {});
  return {
    ...order,
    pagamentoRecebido: true,
    pagoEm: paidAt,
    pagamentoAtualizadoEm: paidAt,
    pagamentoAtualizadoPor: actorUid,
    pagamentoHistorico: [...history, { recebido: true, em: paidAt, adminUid: actorUid }]
  };
}

export function shouldQueueAutomaticPrint(order) {
  const rawStatus = String(order?.status || "").toLowerCase();
  if (rawStatus !== "pendente" && rawStatus !== "novo") return false;
  const attempts = printAttempts(order?.impressaoControle);
  if (order?.impresso === true || hasPossiblePrint(attempts)) return false;
  const state = effectivePrintState(order);
  if (state === PRINT_STATE.pending) return true;
  if (state !== PRINT_STATE.failed) return false;
  return attempts.filter((attempt) => !attempt.manual).length < 2;
}

export function mergeOrdersById(target, records) {
  for (const record of records) {
    if (!record?.id) continue;
    target.set(record.id, { ...(target.get(record.id) || {}), ...record });
  }
  return target;
}

// Firebase delivers the initial child events before the first value event.
// Batch changes from the same delivery and keep the same listeners across reconnects.
export function subscribeOrderChanges(query, sdk, onOrders, onInitial, onError) {
  let initial = true;
  let active = true;
  let batch = new Map();
  let alert = false;
  const receive = (snapshot) => {
    const order = snapshot.val();
    if (!active || !order) return;
    if (!batch.size) {
      queueMicrotask(() => {
        if (!active) return;
        const records = [...batch.values()];
        const notify = alert;
        batch = new Map();
        alert = false;
        onOrders(records, notify);
      });
    }
    batch.set(snapshot.key, { ...order, id: snapshot.key });
    if (!initial) alert = true;
  };
  const added = sdk.onChildAdded(query, receive, onError);
  const changed = sdk.onChildChanged(query, receive, onError);
  const ready = sdk.onValue(query, (snapshot) => {
    initial = false;
    onInitial?.(snapshot);
  }, onError, { onlyOnce: true });
  return () => {
    active = false;
    added();
    changed();
    ready();
  };
}

export function historyCursorFromPage(records) {
  if (!records?.length) return null;
  const first = records[0];
  return { value: first.criadoEm ?? null, key: first.id };
}

export function compareOrdersNewestFirst(a, b) {
  const timeDifference = (timestampForOrder(b) || 0) - (timestampForOrder(a) || 0);
  return timeDifference || String(b.id).localeCompare(String(a.id));
}

export function timestampForOrder(order) {
  const created = order?.criadoEm;
  if (typeof created === "number" && Number.isFinite(created) && created > 0) return created;
  if (typeof created === "string" && created.trim()) {
    const parsed = Date.parse(created);
    if (Number.isFinite(parsed)) return parsed;
  }

  const rawDate = String(order?.dataFormatada || order?.data || "").match(/(\d{2})\/(\d{2})\/(\d{4})/);
  if (!rawDate) return null;
  const rawTime = String(order?.horario || order?.dataFormatada || "").match(/(\d{1,2}):(\d{2})/);
  const hour = rawTime ? Number(rawTime[1]) : 12;
  const minute = rawTime ? Number(rawTime[2]) : 0;
  if (hour > 23 || minute > 59) return null;
  return Date.UTC(Number(rawDate[3]), Number(rawDate[2]) - 1, Number(rawDate[1]), hour + 3, minute);
}

function bahiaDateParts(ms) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bahia",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date(ms));
  return Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, Number(part.value)]));
}

export function periodBounds(period, now = Date.now()) {
  if (period === "todos") return { start: null, end: null };
  if (period === "semana") return { start: now - 7 * 86400000, end: now };

  let year;
  let month;
  let day;
  if (String(period).startsWith("m:")) {
    const match = String(period).match(/^m:(\d{4})-(\d{2})$/);
    if (!match) return { start: null, end: null };
    year = Number(match[1]);
    month = Number(match[2]);
    day = 1;
  } else {
    ({ year, month, day } = bahiaDateParts(now));
    if (period === "mes") day = 1;
    if (period === "ano") {
      month = 1;
      day = 1;
    }
  }

  const start = Date.UTC(year, month - 1, day, 3);
  const end = period === "hoje"
    ? start + 86400000
    : period === "mes" || String(period).startsWith("m:")
      ? Date.UTC(year, month, 1, 3)
      : period === "ano"
        ? Date.UTC(year + 1, 0, 1, 3)
        : null;
  return { start, end };
}

export function orderIsWithinPeriod(order, bounds) {
  const timestamp = timestampForOrder(order);
  if (timestamp === null) return false;
  return (bounds.start === null || timestamp >= bounds.start)
    && (bounds.end === null || timestamp < bounds.end);
}

export function pendingOrdersOutsidePeriod(orders, period, bounds, matches = () => true) {
  if (period === "todos") return [];
  return orders.filter((order) =>
    normalizeOrderStatus(order?.status) === "pendente"
    && !orderIsWithinPeriod(order, bounds)
    && matches(order)
  );
}

export function amountInCents(order) {
  const total = order?.total != null
    ? Number(order.total)
    : order?.subtotal != null && order?.taxaEntrega != null
      ? Number(order.subtotal) + Number(order.taxaEntrega)
      : NaN;
  if (!Number.isFinite(total) || total < 0) return null;
  const cents = Math.round(total * 100);
  return Number.isSafeInteger(cents) ? cents : null;
}

export function financialSummary(orders) {
  const unique = new Map();
  for (const order of orders) {
    if (order?.id) unique.set(order.id, order);
  }

  const summary = {
    orders: 0,
    completed: 0,
    totalCents: 0,
    receivedCents: 0,
    pendingCents: 0,
    completedCents: 0,
    invalidAmounts: 0
  };
  for (const order of unique.values()) {
    if (normalizeOrderStatus(order.status) === "cancelado") continue;
    summary.orders++;
    const cents = amountInCents(order);
    if (cents === null) {
      summary.invalidAmounts++;
      continue;
    }
    summary.totalCents += cents;
    if (paymentIsReceived(order)) summary.receivedCents += cents;
    else summary.pendingCents += cents;
    if (normalizeOrderStatus(order.status) === "concluido") {
      summary.completed++;
      summary.completedCents += cents;
    }
  }
  return summary;
}

const SENSITIVE_CACHE_KEY = /^chuas\.(?:orders?|pedidos?|customers?|clientes?)(?:[._-]|$)/i;
const RETIRED_ID_CACHE_KEYS = ["chuas.fila_imp", "chuas.vistos_alerta"];

export function cleanPanelCaches(storage) {
  const removed = [];
  for (let index = storage.length - 1; index >= 0; index--) {
    const key = storage.key(index);
    if (key && (SENSITIVE_CACHE_KEY.test(key) || RETIRED_ID_CACHE_KEYS.includes(key))) {
      storage.removeItem(key);
      removed.push(key);
    }
  }
  return removed;
}
