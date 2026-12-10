import assert from "node:assert/strict";
import test from "node:test";
import {
  PRINT_STATE,
  amountInCents,
  buildTomateEscPosReceipt,
  claimPrintState,
  cleanPanelCaches,
  compareOrdersNewestFirst,
  effectivePrintState,
  encodeEscPosCp860,
  financialSummary,
  finishPrintState,
  historyCursorFromPage,
  markOrderPaymentReceived,
  markStalePrintIndeterminate,
  mergeOrdersById,
  orderIsWithinPeriod,
  ordersPathForHostname,
  paymentIsReceived,
  pendingOrdersOutsidePeriod,
  periodBounds,
  requestBrowserPrint,
  shouldQueueAutomaticPrint,
  subscribeOrderChanges,
  timestampForOrder
} from "./painel-logic.mjs";

const claim = (current, deviceId, options = {}) => claimPrintState(current, {
  attemptId: options.attemptId || `${deviceId}-attempt`,
  actorUid: options.actorUid || "admin-uid",
  deviceId,
  manual: options.manual || false,
  now: options.now || 1000
});

test("live listeners deliver initial orders silently and merge new and reconnected orders by Firebase key", async () => {
  const listeners = new Map();
  const listen = (event) => (_query, callback) => {
    listeners.set(event, callback);
    return () => listeners.delete(event);
  };
  const sdk = {
    onChildAdded: listen("added"),
    onChildChanged: listen("changed"),
    onValue(_query, callback, _error, options) {
      assert.equal(options.onlyOnce, true);
      return listen("ready")(_query, callback);
    }
  };
  const orders = new Map();
  const deliveries = [];
  const stop = subscribeOrderChanges("pedidos_teste", sdk, (records, alert) => {
    mergeOrdersById(orders, records);
    deliveries.push({ ids: records.map(({ id }) => id), alert });
  });
  const emit = (event, key, data) => listeners.get(event)({ key, val: () => data });
  emit("added", "historico", { total: 20, status: "concluido" });
  listeners.get("ready")();
  await Promise.resolve();
  emit("added", "novo", { id: "id-desatualizado", total: 33, status: "pendente" });
  emit("changed", "novo", { total: 33, status: "pendente" });
  await Promise.resolve();
  // The SDK resumes the subscription, replaying an update and delivering an order missed offline.
  emit("changed", "novo", { total: 33, status: "confirmado", pagamentoRecebido: true });
  emit("added", "offline", { total: 9, status: "pendente" });
  await Promise.resolve();
  assert.deepEqual(deliveries, [
    { ids: ["historico"], alert: false },
    { ids: ["novo"], alert: true },
    { ids: ["novo", "offline"], alert: true }
  ]);
  assert.equal(orders.get("novo").status, "confirmado");
  assert.equal(financialSummary([...orders.values()]).totalCents, 6200);
  assert.equal(financialSummary([...orders.values()]).receivedCents, 3300);
  emit("added", "apos-sair", { total: 100 });
  stop();
  await Promise.resolve();
  assert.equal(orders.size, 3);
  assert.equal(listeners.size, 0);
});

test("Chrome returning undefined records a request and a failed manual reprint cannot trigger an automatic duplicate", () => {
  let requests = 0;
  const browser = { print() { requests++; } };
  const processing = claim(null, "device-a");
  const result = requestBrowserPrint(browser);
  assert.equal(result.estado, PRINT_STATE.forwarded);
  assert.match(result.detalhe, /saída física/);
  const stored = finishPrintState(processing, processing.activeAttemptId, result.estado, result.detalhe);
  const reloaded = JSON.parse(JSON.stringify(stored));
  assert.equal(shouldQueueAutomaticPrint({ status: "pendente", impressaoControle: reloaded }), false);
  assert.equal(claim(reloaded, "device-b"), null);
  const manual = claim(reloaded, "device-b", { manual: true });
  assert.ok(manual);
  const failed = finishPrintState(manual, manual.activeAttemptId, PRINT_STATE.failed, "Canal indisponível.");
  assert.equal(claim(failed, "device-a"), null);
  assert.equal(shouldQueueAutomaticPrint({ status: "pendente", impressaoControle: failed }), false);
  assert.equal(requests, 1);
});

test("browser print distinguishes an unavailable function from an interrupted request", () => {
  assert.equal(requestBrowserPrint({}).estado, PRINT_STATE.failed);
  assert.equal(requestBrowserPrint({ print() { throw new Error(); } }).estado, PRINT_STATE.indeterminate);
});

test("homologation panel uses pedidos_teste while the commercial host stays on pedidos", () => {
  assert.equal(ordersPathForHostname("pastel-do-chuas.pages.dev"), "pedidos_teste");
  assert.equal(ordersPathForHostname("77ae8090.pastel-do-chuas.pages.dev"), "pedidos_teste");
  assert.equal(ordersPathForHostname("localhost"), "pedidos_teste");
  assert.equal(ordersPathForHostname("127.0.0.1"), "pedidos_teste");
  assert.equal(ordersPathForHostname("aa-arc.github.io"), "pedidos");
});

test("Tomate ESC/POS packet sets 80 mm paper geometry, CP860, line spacing and cutter", () => {
  const packet = buildTomateEscPosReceipt([
    { text: "PEDIDO #42", align: "center", bold: true },
    { text: "Pão, café e açaí" }
  ]);
  const commands = [...packet];
  assert.deepEqual(commands.slice(0, 8), [0x1b, 0x40, 0x1b, 0x74, 0x03, 0x1b, 0x33, 30]);
  assert.ok(commands.some((_, index) =>
    commands[index] === 0x1d && commands[index + 1] === 0x4c
      && commands[index + 2] === 24 && commands[index + 3] === 0
  ));
  assert.ok(commands.some((_, index) =>
    commands[index] === 0x1d && commands[index + 1] === 0x57
      && commands[index + 2] === 16 && commands[index + 3] === 2
  ));
  assert.ok(commands.includes(0x84));
  assert.ok(commands.includes(0x82));
  assert.deepEqual(commands.slice(-3), [0x1d, 0x56, 0x01]);
  assert.deepEqual([...encodeEscPosCp860("ação")], [0x61, 0x87, 0x84, 0x6f]);
});

test("Tomate ESC/POS receipt wraps to 72 mm and can omit the cutter", () => {
  const packet = buildTomateEscPosReceipt(
    [{ text: "A".repeat(49) }],
    { cut: false }
  );
  const bytes = [...packet];
  const firstLine = bytes.indexOf(0x41);
  assert.equal(bytes[firstLine + 44], 0x0a);
  assert.equal(bytes[firstLine + 45], 0x41);
  assert.deepEqual(bytes.slice(-3), [0x0a, 0x0a, 0x0a]);
});

test("repeated order snapshots deduplicate by the persistent order ID", () => {
  const map = new Map();
  mergeOrdersById(map, [{ id: "p1", total: 14 }, { id: "p1", status: "pendente" }]);
  assert.equal(map.size, 1);
  assert.deepEqual(map.get("p1"), { id: "p1", total: 14, status: "pendente" });
});

test("two tabs and devices cannot claim the same active print state", async () => {
  let stored = null;
  const contenders = ["device-a", "device-b"].map((deviceId) => Promise.resolve().then(() => {
    const next = claim(stored, deviceId);
    if (next) stored = next;
    return next;
  }));
  const results = await Promise.all(contenders);
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(stored.state, PRINT_STATE.processing);
});

test("an indeterminate print is never automatically retried", () => {
  const processing = claim(null, "device-a");
  const unknown = finishPrintState(processing, "device-a-attempt", PRINT_STATE.indeterminate, "No response.");
  assert.equal(shouldQueueAutomaticPrint({ status: "pendente", impressaoControle: unknown }), false);
  assert.equal(claim(unknown, "device-b"), null);
});

test("null entries in persisted print attempts are ignored without allowing duplicate automatic prints", () => {
  const confirmed = {
    state: PRINT_STATE.pending,
    attempts: [null, { id: "confirmed-attempt", state: PRINT_STATE.confirmed, manual: false }]
  };
  assert.equal(shouldQueueAutomaticPrint({ status: "pendente", impressaoControle: confirmed }), false);
  assert.equal(claim(confirmed, "device-b"), null);

  const processing = {
    state: PRINT_STATE.processing,
    activeAttemptId: "active-attempt",
    attempts: [null, { id: "active-attempt", state: PRINT_STATE.processing, manual: true }]
  };
  const finished = finishPrintState(
    processing,
    "active-attempt",
    PRINT_STATE.indeterminate,
    "Browser print result requires confirmation.",
    { now: 5000 }
  );
  assert.equal(finished.state, PRINT_STATE.indeterminate);
  assert.deepEqual(finished.attempts, [{
    id: "active-attempt",
    state: PRINT_STATE.indeterminate,
    manual: true,
    detail: "Browser print result requires confirmation.",
    finishedAt: 5000
  }]);
  assert.equal(shouldQueueAutomaticPrint({ status: "pendente", impressaoControle: finished }), false);
});

test("manual reprint records the actor and requires the caller to choose manual mode", () => {
  const unknown = { state: PRINT_STATE.indeterminate, attempts: [] };
  assert.equal(claim(unknown, "device-a"), null);
  const reprint = claim(unknown, "device-a", { manual: true, attemptId: "manual-1" });
  assert.equal(reprint.activeAttemptId, "manual-1");
  assert.equal(reprint.attempts.at(-1).manual, true);
  assert.equal(reprint.attempts.at(-1).actorUid, "admin-uid");
});

test("confirmed outcome is recorded only when the channel explicitly confirms it", () => {
  const processing = claim(null, "device-a");
  const forwarded = finishPrintState(processing, "device-a-attempt", PRINT_STATE.forwarded, "USB accepted bytes.");
  assert.equal(effectivePrintState({ impressaoControle: forwarded, impresso: false }), PRINT_STATE.forwarded);
});

test("known print failures receive bounded automatic retries", () => {
  let state = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const claimed = claim(state, "device-a", { attemptId: `a${attempt}` });
    assert.ok(claimed);
    state = finishPrintState(claimed, `a${attempt}`, PRINT_STATE.failed, "Device unavailable.");
  }
  assert.equal(shouldQueueAutomaticPrint({ status: "pendente", impressaoControle: state }), false);
  assert.equal(claim(state, "device-a"), null);
});

test("a stale in-progress print becomes indeterminate, not retryable", () => {
  const processing = claim(null, "device-a", { now: 1000 });
  assert.equal(markStalePrintIndeterminate(processing, 2000, 5000), null);
  const unknown = markStalePrintIndeterminate(processing, 7000, 5000);
  assert.equal(unknown.state, PRINT_STATE.indeterminate);
  assert.equal(unknown.attempts[0].state, PRINT_STATE.indeterminate);
});

test("pending orders are recoverable after reconnect and after page reload", () => {
  const records = [
    { id: "new", status: "novo" },
    { id: "old", status: "pendente", impresso: false },
    { id: "legacy-unknown-status", impresso: false },
    { id: "done", status: "concluido" },
    { id: "printed", status: "pendente", impressaoEstado: "enviado" },
    { id: "unknown", status: "pendente", impressaoEstado: "incerto" }
  ];
  assert.deepEqual(records.filter(shouldQueueAutomaticPrint).map((order) => order.id), ["new", "old"]);
});

test("legacy print fields remain conservative and compatible", () => {
  assert.equal(effectivePrintState({ impressaoEstado: "incerto" }), PRINT_STATE.indeterminate);
  assert.equal(effectivePrintState({ impressaoEstado: "enviado" }), PRINT_STATE.forwarded);
  assert.equal(effectivePrintState({ impresso: true }), PRINT_STATE.forwarded);
  assert.equal(shouldQueueAutomaticPrint({ status: "pendente", impresso: true, impressaoEstado: "falha" }), false);
});

test("more than thirty historical records can be merged without duplicates", () => {
  const map = new Map();
  const pageA = Array.from({ length: 30 }, (_, index) => ({ id: `p${index}`, criadoEm: index }));
  const pageB = Array.from({ length: 31 }, (_, index) => ({ id: `p${index + 29}`, criadoEm: index + 29 }));
  mergeOrdersById(map, pageA);
  mergeOrdersById(map, pageB);
  assert.equal(map.size, 60);
  assert.deepEqual([...map.values()].sort(compareOrdersNewestFirst).slice(0, 2).map((order) => order.criadoEm), [59, 58]);
});

test("history pagination cursor includes the order key to preserve equal timestamps", () => {
  const page = [
    { id: "p-a", criadoEm: 500 },
    { id: "p-b", criadoEm: 500 },
    { id: "p-c", criadoEm: 499 }
  ];
  assert.deepEqual(historyCursorFromPage(page), { value: 500, key: "p-a" });
});

test("legacy orders without criadoEm can use a valid Bahia date and time", () => {
  const timestamp = timestampForOrder({ data: "09/12/2026", horario: "16:30" });
  assert.equal(new Date(timestamp).toISOString(), "2026-12-09T19:30:00.000Z");
  assert.equal(timestampForOrder({ data: "invalid" }), null);
});

test("completion and payment states are independent", () => {
  assert.equal(paymentIsReceived({ status: "concluido", formaPagamento: "Pix" }), false);
  assert.equal(paymentIsReceived({ status: "pendente", pagamentoRecebido: true }), true);
  const summary = financialSummary([
    { id: "completed-unpaid", status: "concluido", total: 14 },
    { id: "paid-pending", status: "pendente", total: 7, pagamentoRecebido: true }
  ]);
  assert.equal(summary.receivedCents, 700);
  assert.equal(summary.pendingCents, 1400);
});

test("explicit payment action appends an auditable admin event without completing the order", () => {
  const order = { id: "p1", status: "pendente", pagamentoRecebido: false };
  const updated = markOrderPaymentReceived(order, "admin-uid", 1234);
  assert.equal(updated.status, "pendente");
  assert.equal(updated.pagamentoRecebido, true);
  assert.deepEqual(updated.pagamentoHistorico, [{ recebido: true, em: 1234, adminUid: "admin-uid" }]);
  assert.equal(markOrderPaymentReceived(updated, "admin-uid", 5678), undefined);
});

test("financial totals use unique IDs and integer cents", () => {
  const summary = financialSummary([
    { id: "same", status: "pendente", total: 10.1 },
    { id: "same", status: "pendente", total: 10.1 },
    { id: "paid", status: "concluido", total: 20.2, pagamentoRecebido: true }
  ]);
  assert.equal(summary.orders, 2);
  assert.equal(summary.totalCents, 3030);
  assert.equal(summary.receivedCents, 2020);
  assert.equal(summary.pendingCents, 1010);
  assert.equal(summary.completedCents, 2020);
  assert.equal(amountInCents({ subtotal: 10, taxaEntrega: 5 }), 1500);
});

test("invalid historical amounts are excluded and surfaced as incomplete", () => {
  const summary = financialSummary([
    { id: "good", total: 10, status: "pendente" },
    { id: "bad", total: "not-money", status: "pendente" }
  ]);
  assert.equal(summary.totalCents, 1000);
  assert.equal(summary.invalidAmounts, 1);
});

test("cancelled records are not included in financial aggregates", () => {
  const summary = financialSummary([
    { id: "cancelled", status: "cancelado", total: 50, pagamentoRecebido: true },
    { id: "valid", status: "pendente", total: 10 }
  ]);
  assert.equal(summary.orders, 1);
  assert.equal(summary.totalCents, 1000);
});

test("date-period boundaries use America/Bahia and omit dates outside the period", () => {
  const now = Date.parse("2026-12-09T19:00:00.000Z");
  const bounds = periodBounds("hoje", now);
  assert.equal(bounds.start, Date.parse("2026-12-09T03:00:00.000Z"));
  assert.equal(bounds.end, Date.parse("2026-12-10T03:00:00.000Z"));
  assert.equal(orderIsWithinPeriod({ criadoEm: bounds.start }, bounds), true);
  assert.equal(orderIsWithinPeriod({ criadoEm: bounds.end }, bounds), false);
});

test("old pending orders stay visible outside a selected period without changing the filter range", () => {
  const bounds = periodBounds("hoje", Date.parse("2026-12-09T19:00:00.000Z"));
  const pending = [
    { id: "yesterday", status: "pendente", criadoEm: bounds.start - 1 },
    { id: "today", status: "pendente", criadoEm: bounds.start },
    { id: "completed", status: "concluido", criadoEm: bounds.start - 1 },
    { id: "legacy-date-unknown", status: "pendente" }
  ];
  assert.deepEqual(
    pendingOrdersOutsidePeriod(pending, "hoje", bounds).map((order) => order.id),
    ["yesterday", "legacy-date-unknown"]
  );
  assert.deepEqual(pendingOrdersOutsidePeriod(pending, "todos", { start: null, end: null }), []);
});

test("week and historic month filters preserve their selected time ranges", () => {
  const now = Date.parse("2026-12-09T19:00:00.000Z");
  const week = periodBounds("semana", now);
  const month = periodBounds("m:2026-11", now);
  assert.equal(week.start, now - 7 * 86400000);
  assert.equal(month.start, Date.parse("2026-11-01T03:00:00.000Z"));
  assert.equal(month.end, Date.parse("2026-12-01T03:00:00.000Z"));
});

test("sensitive order caches are removed while settings and Firebase auth are preserved", () => {
  const values = new Map([
    ["chuas.pedidos_cache", "personal data"],
    ["chuas.customers", "personal data"],
    ["chuas.fila_imp", "[order-id]"],
    ["chuas.volume", "80"],
    ["firebase:authUser:test", "auth"]
  ]);
  const storage = {
    get length() { return values.size; },
    key(index) { return [...values.keys()][index] ?? null; },
    removeItem(key) { values.delete(key); }
  };
  cleanPanelCaches(storage);
  assert.deepEqual([...values.keys()], ["chuas.volume", "firebase:authUser:test"]);
});
