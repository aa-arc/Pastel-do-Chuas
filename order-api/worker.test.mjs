import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { handleOrderRequest, isStoreOpenAt, validateOrderPayload } from "./worker.mjs";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" }
});

const env = {
  PRODUCT_AVAILABILITY: { getByName: () => ({ unavailable: async () => [] }) },
  ALLOWED_ORIGINS: "https://pastel.example",
  ORDER_IP_LIMITER: { limit: async () => ({ success: true }) },
  ORDER_PHONE_LIMITER: { limit: async () => ({ success: true }) },
  FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({
    project_id: "pastel-do-chuas",
    client_email: "test@pastel-do-chuas.iam.gserviceaccount.com",
    private_key: privateKey
  })
};

function draft(overrides = {}) {
  return {
    id: "order-test-0001",
    customerName: "João da Silva",
    phone: "(74) 99999-1234",
    deliveryType: "entrega",
    address: "Rua das Flores, 123",
    neighborhood: "Nair Barreto 2",
    reference: "Perto da praça",
    gpsUrl: "",
    items: [{ productId: 4, quantity: 2 }, { productId: 14, quantity: 1 }],
    paymentMethod: "Pix na maquininha",
    cashTendered: "",
    exactChange: false,
    cardBrand: "",
    cardMode: "",
    observations: "Sem cebola",
    ...overrides
  };
}

function request(body, origin = "https://pastel.example") {
  return new Request("https://orders.example/order", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
      "CF-Connecting-IP": "203.0.113.10"
    },
    body: JSON.stringify(body)
  });
}

function firebaseMock(records = new Map(), failWrite = false, expectedTarget = {
  collection: "pedidos",
  writerUid: "order-api"
}, failures = {}) {
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(input);
    calls.push({ url, init });
    if (url.hostname === "identitytoolkit.googleapis.com") {
      const customToken = JSON.parse(init.body).token;
      const claims = JSON.parse(Buffer.from(customToken.split(".")[1], "base64url").toString("utf8"));
      assert.equal(claims.uid, expectedTarget.writerUid);
      assert.equal(claims.claims.orderWriter, true);
      assert.equal(claims.claims.orderCollection, expectedTarget.collection);
      assert.match(claims.claims.orderId, /^order-test-/);
      if (failures.authStatus) return new Response(null, { status: failures.authStatus });
      return Response.json({ idToken: "unit-test-id-token" });
    }
    const pathSegments = url.pathname.split("/").filter(Boolean);
    const collection = pathSegments.at(-2);
    assert.equal(collection, expectedTarget.collection);
    const id = decodeURIComponent(url.pathname.split("/").pop().replace(/\.json$/, ""));
    const recordKey = `${collection}/${id}`;
    assert.equal(url.searchParams.get("auth"), "unit-test-id-token");
    if (init.method === "GET" && failures.readStatus) {
      return new Response(null, { status: failures.readStatus });
    }
    if (init.method === "PUT") {
      if (failWrite) throw new Error("network unavailable");
      if (records.has(recordKey)) return new Response(null, { status: 412 });
      assert.equal(init.headers["If-Match"], "null_etag");
      assert.equal(url.searchParams.get("auth"), "unit-test-id-token");
      records.set(recordKey, JSON.parse(init.body));
      return Response.json(records.get(recordKey));
    }
    if (init.method === "GET") return Response.json(records.get(recordKey) ?? null);
    throw new Error("Unexpected Firebase method.");
  };
  return { fetchImpl, records, calls };
}

const openClock = () => new Date("2026-12-09T23:30:00.000Z");

test("recalcula preço, taxa e total no servidor e cria schema do painel", async () => {
  const db = firebaseMock();
  const response = await handleOrderRequest(request(draft()), env, db.fetchImpl, openClock);
  const result = await response.json();

  assert.equal(response.status, 201);
  assert.equal(result.idToken, undefined);
  assert.equal(result.pedido.subtotal, 19);
  assert.equal(result.pedido.taxaEntrega, 7);
  assert.equal(result.pedido.total, 26);
  assert.equal(result.pedido.itens[0].preco, 7);
  assert.equal(result.pedido.status, "pendente");
  assert.equal(result.pedido.pagamentoRecebido, false);
  assert.equal(result.pedido.impresso, false);
  assert.equal(result.pedido.cliente, "João da Silva");
  assert.equal(result.pedido.referencia, "Perto da praça");
  assert.equal(typeof result.pedido.criadoEm, "number");
  assert.match(result.pedido.data, /^\d{2}\/\d{2}\/\d{4}$/);
  assert.match(result.pedido.horario, /^\d{2}:\d{2}$/);
  assert.equal(db.records.size, 1);
});

test("rejeita preço/subtotal enviado pelo cliente", () => {
  assert.throws(
    () => validateOrderPayload(draft({ subtotal: 0.01 })),
    /campos não permitidos/i
  );
  assert.throws(
    () => validateOrderPayload(draft({ items: [{ productId: 4, quantity: 2, price: 0.01 }] })),
    /somente identificador e quantidade/i
  );
  assert.throws(
    () => validateOrderPayload(draft({ status: "concluido", pagamentoRecebido: true, impresso: true })),
    /campos não permitidos/i
  );
  assert.throws(
    () => validateOrderPayload(draft({ collection: "pedidos_teste" })),
    /campos não permitidos/i
  );
});

test("valida bairro, quantidade, pagamento e troco no servidor", () => {
  assert.throws(() => validateOrderPayload(draft({ neighborhood: "Outro bairro" })), /bairro de entrega válido/i);
  assert.throws(() => validateOrderPayload(draft({ items: [{ productId: 4, quantity: 0 }] })), /quantidade inválida/i);
  assert.throws(() => validateOrderPayload(draft({ items: [{ productId: 4, quantity: 99 }, { productId: 3, quantity: 1 }] })), /quantidade total/i);
  assert.throws(() => validateOrderPayload(draft({ paymentMethod: "Dinheiro", cashTendered: "1" })), /menor que o total/i);
  const pickup = validateOrderPayload(draft({
    deliveryType: "retirada",
    address: "",
    neighborhood: "",
    items: [{ productId: 4, quantity: 2 }]
  }));
  assert.equal(pickup.deliveryFeeCents, 0);
  assert.equal(pickup.totalCents, 1400);
});

test("catálogo e bairros do Worker correspondem ao cardápio oficial", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const catalog = [...html.matchAll(/\{\s*id:\s*(\d+),\s*category:\s*'[^']+',\s*name:\s*'([^']+)',\s*price:\s*([\d.]+)/g)]
    .map((match) => ({ productId: Number(match[1]), nome: match[2], preco: Number(match[3]) }));
  const serverOrder = validateOrderPayload(draft({
    items: catalog.map((item) => ({ productId: item.productId, quantity: 1 }))
  }));
  assert.deepEqual(serverOrder.items.map(({ nome, preco }) => ({ nome, preco })), catalog.map(({ nome, preco }) => ({ nome, preco })));

  const select = html.match(/<select id="bairro"[^>]*>([\s\S]*?)<\/select>/)?.[1];
  assert.ok(select);
  const neighborhoods = [...select.matchAll(/<option value="([^"]+)"/g)].map((match) => match[1]).filter(Boolean);
  assert.equal(neighborhoods.length, 14);
  for (const neighborhood of neighborhoods) {
    const order = validateOrderPayload(draft({ neighborhood, items: [{ productId: 4, quantity: 2 }] }));
    assert.equal(order.deliveryFeeCents, neighborhood === "Nair Barreto 2" ? 700 : 500);
  }
});

test("a mesma chave e payload retornam o pedido existente; payload diferente conflita", async () => {
  const db = firebaseMock();
  const first = await handleOrderRequest(request(draft()), env, db.fetchImpl, openClock);
  const retry = await handleOrderRequest(request(draft()), env, db.fetchImpl, openClock);
  const conflict = await handleOrderRequest(request(draft({ observations: "Com cebola" })), env, db.fetchImpl, openClock);

  assert.equal(first.status, 201);
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).duplicate, true);
  assert.equal(conflict.status, 409);
  assert.equal(db.records.size, 1);
});

test("duas gravações simultâneas do mesmo ID não criam pedidos duplicados", async () => {
  const records = new Map();
  let reads = 0;
  let releaseReads;
  const bothReads = new Promise((resolve) => { releaseReads = resolve; });
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(input);
    if (url.hostname === "identitytoolkit.googleapis.com") {
      return Response.json({ idToken: "unit-test-id-token" });
    }
    const id = decodeURIComponent(url.pathname.split("/").pop().replace(/\.json$/, ""));
    if (init.method === "GET") {
      reads++;
      if (reads === 2) releaseReads();
      await bothReads;
      return Response.json(records.get(id) ?? null);
    }
    if (init.method === "PUT") {
      if (records.has(id)) return new Response(null, { status: 412 });
      records.set(id, JSON.parse(init.body));
      return Response.json(records.get(id));
    }
    throw new Error("Unexpected Firebase method.");
  };
  const outcomes = await Promise.all([
    handleOrderRequest(request(draft()), env, fetchImpl, openClock),
    handleOrderRequest(request(draft()), env, fetchImpl, openClock)
  ]);
  const statuses = outcomes.map((result) => result.status).sort();

  assert.deepEqual(statuses, [200, 201]);
  assert.equal(records.size, 1);
});

test("reconhece retry idempotente mesmo depois do fechamento sem aceitar pedido novo", async () => {
  const db = firebaseMock();
  const first = await handleOrderRequest(request(draft()), env, db.fetchImpl, openClock);
  const afterClose = await handleOrderRequest(
    request(draft()),
    env,
    db.fetchImpl,
    () => new Date("2026-12-10T02:00:00.000Z")
  );
  const closedNew = await handleOrderRequest(
    request(draft({ id: "order-test-0002" })),
    env,
    db.fetchImpl,
    () => new Date("2026-12-10T02:00:00.000Z")
  );

  assert.equal(first.status, 201);
  assert.equal(afterClose.status, 200);
  assert.equal((await afterClose.json()).duplicate, true);
  assert.equal(closedNew.status, 422);
  assert.equal(db.records.size, 1);
});

test("erro de conexão mantém a mesma chave disponível para nova tentativa", async () => {
  const db = firebaseMock(new Map(), true);
  const failed = await handleOrderRequest(request(draft()), env, db.fetchImpl, openClock);
  assert.equal(failed.status, 503);

  const retryDb = firebaseMock(db.records);
  const retried = await handleOrderRequest(request(draft()), env, retryDb.fetchImpl, openClock);
  assert.equal(retried.status, 201);
  assert.equal((await retried.json()).pedido.id, "order-test-0001");
  assert.equal(db.records.size, 1);
});

test("diagnóstico do Worker de teste identifica binding ausente sem registrar dados do pedido", async () => {
  const testEnv = {
    ...env,
    ORDER_ENV: "test",
    ALLOW_OUTSIDE_BUSINESS_HOURS: "true"
  };
  delete testEnv.ORDER_IP_LIMITER;
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);
  let response;
  try {
    response = await handleOrderRequest(request(draft()), testEnv, firebaseMock().fetchImpl, openClock);
  } finally {
    console.error = originalError;
  }

  assert.equal(response.status, 503);
  assert.equal(errors.length, 1);
  assert.deepEqual(errors[0][1], {
    stage: "rate-limit-bindings",
    type: "Error",
    status: null
  });
  assert.doesNotMatch(JSON.stringify(errors), /João da Silva|99999-1234|private_key|client_email/);
});

test("diagnóstico do Worker de teste identifica rejeição pelo Firebase Auth sem expor token", async () => {
  const testEnv = {
    ...env,
    ORDER_ENV: "test",
    ALLOW_OUTSIDE_BUSINESS_HOURS: "true"
  };
  const db = firebaseMock(new Map(), false, {
    collection: "pedidos_teste",
    writerUid: "order-api-test"
  }, { authStatus: 401 });
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);
  let response;
  try {
    response = await handleOrderRequest(
      request(draft(), "https://pastel-do-chuas.pages.dev"),
      { ...testEnv, ALLOWED_ORIGINS: "https://pastel-do-chuas.pages.dev" },
      db.fetchImpl,
      openClock
    );
  } finally {
    console.error = originalError;
  }

  assert.equal(response.status, 503);
  assert.deepEqual(errors[0][1], {
    stage: "firebase-auth-exchange",
    type: "Error",
    status: 401
  });
  assert.equal(db.records.size, 0);
  assert.doesNotMatch(JSON.stringify(errors), /unit-test-id-token|private_key|client_email/);
});

test("diagnóstico identifica rejeição do Realtime Database e mantém pedidos_teste isolado", async () => {
  const testEnv = {
    ...env,
    ALLOWED_ORIGINS: "https://pastel-do-chuas.pages.dev",
    ORDER_ENV: "test",
    ALLOW_OUTSIDE_BUSINESS_HOURS: "true"
  };
  const db = firebaseMock(new Map(), false, {
    collection: "pedidos_teste",
    writerUid: "order-api-test"
  }, { readStatus: 401 });
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);
  let response;
  try {
    response = await handleOrderRequest(
      request(draft(), "https://pastel-do-chuas.pages.dev"),
      testEnv,
      db.fetchImpl,
      openClock
    );
  } finally {
    console.error = originalError;
  }

  assert.equal(response.status, 503);
  assert.deepEqual(errors[0][1], {
    stage: "firebase-order-read",
    type: "Error",
    status: 401
  });
  assert.ok(db.calls.filter(({ url }) => url.hostname !== "identitytoolkit.googleapis.com")
    .every(({ url }) => url.pathname.startsWith("/pedidos_teste/")));
  assert.equal(db.records.size, 0);
});

test("bloqueia origens não autorizadas antes de consultar o Firebase", async () => {
  const db = firebaseMock();
  const response = await handleOrderRequest(request(draft(), "https://attacker.example"), env, db.fetchImpl);
  assert.equal(response.status, 403);
  assert.equal(db.calls.length, 0);
});

test("rejeita UTF-8 inválido, JSON inválido e corpo excessivo antes da autenticação Firebase", async () => {
  const db = firebaseMock();
  const malformed = new Request("https://orders.example/order", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://pastel.example",
      "CF-Connecting-IP": "203.0.113.10"
    },
    body: "{"
  });
  const invalidUtf8 = new Request("https://orders.example/order", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://pastel.example",
      "CF-Connecting-IP": "203.0.113.10"
    },
    body: new Uint8Array([0x7b, 0x22, 0x6e, 0x22, 0x3a, 0x22, 0xc3, 0x28, 0x22, 0x7d])
  });
  const invalidResponse = await handleOrderRequest(malformed, env, db.fetchImpl, openClock);
  const invalidUtf8Response = await handleOrderRequest(invalidUtf8, env, db.fetchImpl, openClock);
  const oversizedResponse = await handleOrderRequest(
    request(draft({ observations: "x".repeat(20000) })),
    env,
    db.fetchImpl,
    openClock
  );
  assert.equal(invalidResponse.status, 400);
  assert.equal(invalidUtf8Response.status, 400);
  assert.match((await invalidUtf8Response.json()).error, /UTF-8/);
  assert.equal(oversizedResponse.status, 400);
  assert.equal(db.calls.length, 0);
});

test("aplica limites por IP e telefone antes de chamar o Firebase", async () => {
  const db = firebaseMock();
  const limitedEnv = {
    ...env,
    ORDER_IP_LIMITER: { limit: async () => ({ success: false }) }
  };
  const response = await handleOrderRequest(request(draft()), limitedEnv, db.fetchImpl, openClock);
  assert.equal(response.status, 429);
  assert.equal(db.calls.length, 0);

  const phoneLimitedEnv = {
    ...env,
    ORDER_PHONE_LIMITER: { limit: async () => ({ success: false }) }
  };
  const phoneResponse = await handleOrderRequest(request(draft()), phoneLimitedEnv, db.fetchImpl, openClock);
  assert.equal(phoneResponse.status, 429);
  assert.equal(db.calls.length, 0);
});

test("valida horário Bahia, inclusive os limites da janela comercial", () => {
  assert.equal(isStoreOpenAt(new Date("2026-12-09T22:30:00.000Z")), true);
  assert.equal(isStoreOpenAt(new Date("2026-12-09T22:29:00.000Z")), false);
  assert.equal(isStoreOpenAt(new Date("2026-12-10T01:30:00.000Z")), false);
  assert.equal(isStoreOpenAt(new Date("2026-12-10T01:29:00.000Z")), true);
});

test("Worker de teste grava somente em pedidos_teste e aceita pedidos fora do horário", async () => {
  const testEnv = {
    ...env,
    ALLOWED_ORIGINS: "https://pastel-do-chuas.pages.dev",
    ORDER_ENV: "test",
    ALLOW_OUTSIDE_BUSINESS_HOURS: "true"
  };
  const db = firebaseMock(new Map(), false, {
    collection: "pedidos_teste",
    writerUid: "order-api-test"
  });
  const closedClock = () => new Date("2026-12-10T02:00:00.000Z");
  const response = await handleOrderRequest(
    request(draft(), "https://pastel-do-chuas.pages.dev"),
    testEnv,
    db.fetchImpl,
    closedClock
  );
  const result = await response.json();

  assert.equal(response.status, 201);
  assert.equal(result.pedido.id, "order-test-0001");
  assert.equal(db.records.size, 1);
  assert.ok(db.records.has("pedidos_teste/order-test-0001"));
  assert.ok(db.calls.filter(({ url }) => url.hostname !== "identitytoolkit.googleapis.com")
    .every(({ url }) => url.pathname.startsWith("/pedidos_teste/")));
});

test("produção mantém horário comercial e rejeita a flag de horário estendido", async () => {
  const db = firebaseMock();
  const closedClock = () => new Date("2026-12-10T02:00:00.000Z");
  const closedResponse = await handleOrderRequest(request(draft()), env, db.fetchImpl, closedClock);
  const invalidConfigResponse = await handleOrderRequest(
    request(draft()),
    { ...env, ALLOW_OUTSIDE_BUSINESS_HOURS: "true" },
    db.fetchImpl,
    closedClock
  );

  assert.equal(closedResponse.status, 422);
  assert.equal(invalidConfigResponse.status, 503);
  assert.equal(db.records.size, 0);
});

test("regras reservam admin para entrada do próprio UID e escopam token de gravação", async () => {
  const document = JSON.parse(await readFile(new URL("../database.rules.json", import.meta.url), "utf8"));
  const rules = document.rules;
  const panel = await readFile(new URL("../painel de controle/painel.html", import.meta.url), "utf8");
  assert.equal(rules[".read"], false);
  assert.equal(rules[".write"], false);
  assert.equal(rules.admins.$uid[".read"], "auth != null && auth.uid === $uid");
  assert.equal(rules.admins.$uid[".write"], false);
  assert.match(rules.pedidos[".read"], /admins/);
  assert.match(rules.pedidos[".write"], /admins/);
  assert.deepEqual(rules.pedidos[".indexOn"], ["criadoEm", "status", "impressaoControle/state", "impressaoEstado"]);
  assert.match(rules.pedidos.$pedidoId[".read"], /auth.token.orderId === \$pedidoId/);
  assert.match(rules.pedidos.$pedidoId[".write"], /!data.exists\(\) && newData.exists\(\)/);
  assert.deepEqual(rules.pedidos_teste[".indexOn"], ["criadoEm", "status", "impressaoControle/state", "impressaoEstado"]);
  assert.match(rules.pedidos_teste.$pedidoId[".read"], /auth.uid === 'order-api-test'/);
  assert.match(rules.pedidos_teste.$pedidoId[".read"], /auth.token.orderCollection === 'pedidos_teste'/);
  assert.match(rules.pedidos_teste.$pedidoId[".write"], /!data.exists\(\) && newData.exists\(\)/);
  assert.match(panel, /const MODO_DEMO = false;/);
  assert.match(panel, /get\(ref\(db, `admins\/\$\{user\.uid\}`\)\)/);
  assert.ok(panel.indexOf("permissao.val() !== true") < panel.indexOf("abrirPainel(user.email, false)"));
});

test("disponibilidade bloqueia sacola antiga, libera reposição e preserva pedidos confirmados", async () => {
  let unavailable = [];
  const store = { unavailable: async () => unavailable };
  const settings = { ...env, PRODUCT_AVAILABILITY: { getByName: () => store } };
  const db = firebaseMock();
  const send = body => handleOrderRequest(request(body), settings, db.fetchImpl, openClock);
  const prior = draft();
  assert.equal((await send(prior)).status, 201);
  unavailable = ["14"];
  assert.equal((await send(prior)).status, 200);
  const pending = draft({ id: "order-test-pending" });
  const refusal = await send(pending);
  assert.equal(refusal.status, 422);
  assert.match((await refusal.json()).error, /Coca-Cola 350 ml/);
  assert.equal(db.records.size, 1);
  unavailable = [];
  assert.equal((await send(pending)).status, 201);
  store.unavailable = async () => { throw new Error("offline"); };
  assert.equal((await send(draft({ id: "order-test-offline" }))).status, 503);
  assert.equal(db.records.size, 2);
});

test("fechamentos especiais e retornos em horário de Brasília", () => {
  for (const [closed, next] of [["2026-12-24", "2026-12-25"], ["2026-12-31", "2027-01-01"]]) {
    for (const time of ["00:00", "19:30", "21:59", "22:29", "23:59"]) {
      assert.equal(isStoreOpenAt(new Date(closed + "T" + time + ":00-03:00")), false);
    }
    assert.equal(isStoreOpenAt(new Date(next + "T19:29:59-03:00")), false);
    assert.equal(isStoreOpenAt(new Date(next + "T19:30:00-03:00")), true);
    assert.equal(isStoreOpenAt(new Date(next + "T22:30:00-03:00")), false);
  }
  assert.equal(isStoreOpenAt(new Date("2027-12-24T20:00:00-03:00")), true);
});
