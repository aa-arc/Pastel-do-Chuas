import { checkAvailability, handleAvailability } from "./availability.mjs";

const DATABASE_URL = "https://pastel-do-chuas-default-rtdb.firebaseio.com";
const DATABASE_PROJECT_ID = "pastel-do-chuas";
const FIREBASE_API_KEY = "AIzaSyAQbgT96kRZ6wnf0pZfARIfOtf7ifCBNNE";
const MINIMUM_ORDER_CENTS = 1000;
const MAX_QUANTITY_PER_PRODUCT = 99;
const MAX_TOTAL_QUANTITY = 99;
const MAX_CASH_TENDERED_CENTS = 100000;
const MAX_REQUEST_BYTES = 16 * 1024;
const CUSTOM_AUTH_AUDIENCE = "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit";
const CUSTOM_AUTH_URL = `https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${FIREBASE_API_KEY}`;

const PRODUCTS = Object.freeze({
  "1": { nome: "Frango com Catupiry", priceCents: 800 },
  "2": { nome: "Pastel Nordestino", priceCents: 900 },
  "3": { nome: "Queijo e Presunto", priceCents: 700 },
  "4": { nome: "Pastel de Carne", priceCents: 700 },
  "5": { nome: "Pastel de Pizza", priceCents: 700 },
  "6": { nome: "Pastel Especial", priceCents: 800 },
  "7": { nome: "Pastel de Queijo", priceCents: 700 },
  "8": { nome: "Pastel de Frango", priceCents: 700 },
  "11": { nome: "Pastel de Carne com Bacon", priceCents: 900 },
  "12": { nome: "Pastel X-Carne", priceCents: 900 },
  "13": { nome: "Pastel X-Frango", priceCents: 900 },
  "14": { nome: "Coca-Cola 350 ml", priceCents: 500 },
  "15": { nome: "Coca-Cola Zero 350 ml", priceCents: 500 },
  "16": { nome: "Pepsi 350 ml", priceCents: 500 },
  "17": { nome: "Guaraná 350 ml", priceCents: 500 },
  "18": { nome: "Coca-Cola 1 litro", priceCents: 800 },
  "19": { nome: "Coca-Cola Zero 1 litro", priceCents: 800 },
  "25": { nome: "Pepsi 1L", priceCents: 700 },
  "20": { nome: "Tubaína 600 ml", priceCents: 600 },
  "21": { nome: "Suco de maracujá 500 ml", priceCents: 600 },
  "22": { nome: "Suco de maracujá 1 litro", priceCents: 1200 },
  "23": { nome: "Suco de caju 500 ml", priceCents: 600 },
  "24": { nome: "Suco de caju 1 litro", priceCents: 1200 }
});

const DELIVERY_FEES_CENTS = Object.freeze({
  "Centro": 500,
  "Nair Barreto 2": 700,
  "Polivalente": 500,
  "Senhor do Bonfim": 500,
  "BNH Novo": 500,
  "Conjunto Habitacional Raul Teixeira Braga": 500,
  "Zona Comercial": 500,
  "Bairro da Paz": 500,
  "Zona Hospital Julieta Viana": 500,
  "Paramelos": 500,
  "Ponta da Ilha": 500,
  "São Francisco": 500,
  "Santa Maria": 500,
  "Pedrinhas": 500,
  "Guaxinim": 500
});

const PAYMENT_METHODS = new Set(["Pix na maquininha", "Dinheiro", "Cartão"]);
const CARD_BRANDS = new Set(["Visa", "Mastercard", "Elo", "Hipercard", "American Express", "Outra"]);
const CARD_MODES = new Set(["Crédito", "Débito"]);
const INPUT_FIELDS = new Set([
  "id", "customerName", "phone", "deliveryType", "address", "neighborhood",
  "reference", "gpsUrl", "items", "paymentMethod", "cashTendered", "exactChange",
  "cardBrand", "cardMode", "observations"
]);

function response(status, body, corsHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders }
  });
}

function corsFor(request, env) {
  const origin = request.headers.get("Origin");
  const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map((value) => value.trim()).filter(Boolean);
  if (!origin || !allowed.includes(origin)) return null;
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "600",
    "Vary": "Origin"
  };
}

function fail(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function text(value, field, maxLength, required = false) {
  if (typeof value !== "string") throw fail(`Campo inválido: ${field}.`);
  const clean = value.trim();
  if ((required && !clean) || clean.length > maxLength) throw fail(`Campo inválido: ${field}.`);
  return clean;
}

async function readLimitedBody(request) {
  const reader = request.body?.getReader();
  if (!reader) throw fail("O corpo da requisição está vazio.");
  const chunks = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > MAX_REQUEST_BYTES) {
      await reader.cancel().catch(() => {});
      throw fail("Pedido muito grande.");
    }
    chunks.push(value);
  }
  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    throw fail("O corpo da requisição deve estar codificado em UTF-8.");
  }
}

function money(cents) {
  return cents / 100;
}

export function isStoreOpenAt(date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(date);
  const values = Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  const minuteOfDay = Number(values.hour) * 60 + Number(values.minute);
  const day = `${values.year}-${values.month}-${values.day}`;
  return day !== "2026-12-24" && day !== "2026-12-31"
    && minuteOfDay >= 19 * 60 + 30
    && minuteOfDay < 22 * 60 + 30;
}

function parseCashTendered(value) {
  if (typeof value !== "string" || !/^\d{1,6}(?:[.,]\d{1,2})?$/.test(value.trim())) {
    throw fail("Informe um valor válido para o troco.");
  }
  const [whole, fraction = ""] = value.trim().replace(",", ".").split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}

export function validateOrderPayload(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw fail("Pedido inválido.");
  if (Object.keys(input).some((key) => !INPUT_FIELDS.has(key))) {
    throw fail("O pedido contém campos não permitidos.");
  }
  if (typeof input.id !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(input.id)) {
    throw fail("Identificador do pedido inválido.");
  }

  const customerName = text(input.customerName, "nome", 100, true);
  if ((customerName.match(/\p{L}/gu) || []).length < 3) throw fail("Informe um nome com pelo menos três letras.");
  const phone = text(input.phone, "telefone", 30, true);
  if (!/^\d{10,11}$/.test(phone.replace(/\D/g, ""))) throw fail("Informe um telefone com DDD válido.");
  if (input.cashTendered !== undefined && typeof input.cashTendered !== "string") {
    throw fail("Valor para troco inválido.");
  }
  const cardBrand = text(input.cardBrand ?? "", "bandeira", 32);
  const cardMode = text(input.cardMode ?? "", "modalidade do cartão", 16);

  const deliveryType = input.deliveryType;
  if (deliveryType !== "entrega" && deliveryType !== "retirada") throw fail("Modalidade inválida.");
  if (input.exactChange !== undefined && typeof input.exactChange !== "boolean") {
    throw fail("Preferência de troco inválida.");
  }
  const address = text(input.address ?? "", "endereço", 200, deliveryType === "entrega");
  const neighborhood = text(input.neighborhood ?? "", "bairro", 100, deliveryType === "entrega");
  const reference = text(input.reference ?? "", "referência", 160);
  const gpsUrl = text(input.gpsUrl ?? "", "localização", 300);
  if (gpsUrl && !/^https:\/\/www\.google\.com\/maps\?/i.test(gpsUrl)) throw fail("Link de localização inválido.");
  if (deliveryType === "entrega" && !Object.hasOwn(DELIVERY_FEES_CENTS, neighborhood)) {
    throw fail("Selecione um bairro de entrega válido.");
  }

  if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > Object.keys(PRODUCTS).length) {
    throw fail("O pedido precisa conter produtos válidos.");
  }
  const seenProducts = new Set();
  const items = input.items.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw fail("Produto inválido.");
    if (Object.keys(item).some((key) => key !== "productId" && key !== "quantity")) {
      throw fail("Os produtos devem conter somente identificador e quantidade.");
    }
    const productId = String(item.productId);
    const product = PRODUCTS[productId];
    if (!product || seenProducts.has(productId)) throw fail("Produto inválido ou repetido.");
    if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > MAX_QUANTITY_PER_PRODUCT) {
      throw fail("Quantidade inválida.");
    }
    seenProducts.add(productId);
    return {
      nome: product.nome,
      quantidade: item.quantity,
      preco: money(product.priceCents)
    };
  });

  const subtotalCents = input.items.reduce((sum, item) => {
    return sum + PRODUCTS[String(item.productId)].priceCents * item.quantity;
  }, 0);
  if (input.items.reduce((sum, item) => sum + item.quantity, 0) > MAX_TOTAL_QUANTITY) {
    throw fail("A quantidade total de itens excede o limite por pedido.");
  }
  if (subtotalCents < MINIMUM_ORDER_CENTS) throw fail("O pedido mínimo é de R$ 10,00.");

  const deliveryFeeCents = deliveryType === "entrega" ? DELIVERY_FEES_CENTS[neighborhood] : 0;
  const totalCents = subtotalCents + deliveryFeeCents;
  if (!PAYMENT_METHODS.has(input.paymentMethod)) throw fail("Forma de pagamento inválida.");
  if (input.paymentMethod !== "Cartão" && (cardBrand || cardMode)) {
    throw fail("Dados de cartão não se aplicam a esta forma de pagamento.");
  }

  let paymentDescription = input.paymentMethod;
  let cashTendered = 0;
  if (input.paymentMethod === "Dinheiro") {
    if (input.exactChange === true) {
      if (input.cashTendered) throw fail("Remova o valor de troco ou desmarque a opção de valor exato.");
      cashTendered = 0;
      paymentDescription += " (Não precisa de troco)";
    } else {
      cashTendered = parseCashTendered(input.cashTendered);
      if (cashTendered > MAX_CASH_TENDERED_CENTS) throw fail("O valor para troco excede o limite permitido.");
      if (cashTendered < totalCents) throw fail("O valor para troco não pode ser menor que o total.");
    }
  } else if (input.paymentMethod === "Cartão") {
    if (input.exactChange === true || input.cashTendered) throw fail("Dados de troco não se aplicam a pagamento com cartão.");
    if (!CARD_BRANDS.has(cardBrand) || !CARD_MODES.has(cardMode)) {
      throw fail("Informe a bandeira e a modalidade do cartão.");
    }
    paymentDescription += ` na maquininha - ${cardBrand} (${cardMode})`;
  } else if (input.exactChange === true || input.cashTendered || cardBrand || cardMode) {
    throw fail("Dados de troco/cartão não se aplicam a essa forma de pagamento.");
  }

  const observations = text(input.observations ?? "", "observações", 500);
  return {
    id: input.id,
    customerName,
    phone,
    deliveryType,
    address,
    neighborhood,
    reference,
    gpsUrl,
    items,
    subtotalCents,
    deliveryFeeCents,
    totalCents,
    paymentDescription,
    cashTendered,
    observations
  };
}

function base64Url(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function decodePem(pem) {
  const encoded = pem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");
  const binary = atob(encoded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function orderTargetForEnvironment(env) {
  const environment = env.ORDER_ENV || "production";
  if (environment === "test") {
    return {
      collection: "pedidos_teste",
      writerUid: "order-api-test",
      allowOutsideBusinessHours: env.ALLOW_OUTSIDE_BUSINESS_HOURS === "true"
    };
  }
  if (environment !== "production" || env.ALLOW_OUTSIDE_BUSINESS_HOURS === "true") {
    throw new Error("Configuração de ambiente do Worker inválida.");
  }
  return {
    collection: "pedidos",
    writerUid: "order-api",
    allowOutsideBusinessHours: false
  };
}

async function createOrderWriterToken(serviceAccount, orderId, target, fetchImpl, setDiagnosticStage = () => {}) {
  setDiagnosticStage("firebase-token-signing");
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64Url(JSON.stringify({
    iss: serviceAccount.client_email,
    sub: serviceAccount.client_email,
    aud: CUSTOM_AUTH_AUDIENCE,
    iat: now,
    exp: now + 3600,
    uid: target.writerUid,
    claims: {
      orderWriter: true,
      orderCollection: target.collection,
      orderId
    }
  }));
  const unsignedToken = `${header}.${claims}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    decodePem(serviceAccount.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsignedToken));
  const customToken = `${unsignedToken}.${base64Url(new Uint8Array(signature))}`;
  setDiagnosticStage("firebase-auth-exchange");
  const tokenResponse = await fetchImpl(CUSTOM_AUTH_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: customToken, returnSecureToken: true })
  });
  if (!tokenResponse.ok) {
    const error = new Error("Falha ao autenticar o endpoint no Firebase Auth.");
    error.diagnosticStatus = tokenResponse.status;
    throw error;
  }
  setDiagnosticStage("firebase-auth-token-response");
  const token = await tokenResponse.json();
  if (!token.idToken) throw new Error("O Firebase Auth não retornou um token de sessão.");
  return token.idToken;
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function requestHash(payload) {
  const stable = {
    id: payload.id,
    customerName: payload.customerName,
    phone: payload.phone,
    deliveryType: payload.deliveryType,
    address: payload.address,
    neighborhood: payload.neighborhood,
    reference: payload.reference,
    gpsUrl: payload.gpsUrl,
    items: payload.items,
    paymentMethod: payload.paymentDescription,
    cashTendered: payload.cashTendered,
    observations: payload.observations
  };
  return sha256Hex(JSON.stringify(stable));
}

function buildPanelOrder(order, hash, now = Date.now()) {
  const date = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Bahia",
    day: "2-digit",
    month: "2-digit",
    year: "numeric"
  }).format(now);
  const time = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Bahia",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).format(now);
  return {
    id: order.id,
    codigo: order.id.slice(-6).toUpperCase(),
    cliente: order.customerName,
    telefone: order.phone,
    tipoEntrega: order.deliveryType,
    endereco: order.address,
    bairro: order.neighborhood,
    referencia: order.reference,
    gpsUrl: order.gpsUrl,
    itens: order.items,
    subtotal: money(order.subtotalCents),
    taxaEntrega: money(order.deliveryFeeCents),
    total: money(order.totalCents),
    formaPagamento: order.paymentDescription,
    troco: money(order.cashTendered),
    observacoes: order.observations,
    criadoEm: now,
    data: date,
    horario: time,
    dataFormatada: `${date} às ${time}`,
    status: "pendente",
    pagamentoRecebido: false,
    impresso: false,
    idempotencyHash: hash
  };
}

async function databaseRequest(collection, id, method, idToken, body, fetchImpl) {
  const url = new URL(`${DATABASE_URL}/${collection}/${encodeURIComponent(id)}.json`);
  url.searchParams.set("auth", idToken);
  const headers = {};
  if (method === "PUT") {
    headers["Content-Type"] = "application/json";
    headers["If-Match"] = "null_etag";
  }
  return fetchImpl(url, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}

function confirmedDuplicate(existing, hash) {
  if (existing?.idempotencyHash === hash) return { order: existing, duplicate: true };
  throw fail("Esse identificador já está associado a outro pedido. Recarregue o cardápio para iniciar outro pedido.", 409);
}

async function saveIdempotently(order, hash, idToken, target, fetchImpl, now, checkProducts, setDiagnosticStage = () => {}) {
  setDiagnosticStage("firebase-order-read");
  const existingResponse = await databaseRequest(target.collection, order.id, "GET", idToken, undefined, fetchImpl);
  if (!existingResponse.ok) {
    const error = new Error("Não foi possível verificar a tentativa anterior no Firebase.");
    error.diagnosticStatus = existingResponse.status;
    throw error;
  }
  setDiagnosticStage("firebase-order-read-response");
  const existing = await existingResponse.json();
  if (existing) return confirmedDuplicate(existing, hash);
  if (!target.allowOutsideBusinessHours && !isStoreOpenAt(now)) {
    throw fail("A loja está fechada. Consulte o horário de funcionamento no cardápio.", 422);
  }

  await checkProducts();
  setDiagnosticStage("firebase-order-write");
  const panelOrder = buildPanelOrder(order, hash, now.getTime());
  const writeResponse = await databaseRequest(target.collection, order.id, "PUT", idToken, panelOrder, fetchImpl);
  if (writeResponse.status === 412) {
    setDiagnosticStage("firebase-duplicate-read");
    const retryRead = await databaseRequest(target.collection, order.id, "GET", idToken, undefined, fetchImpl);
    if (!retryRead.ok) {
      const error = new Error("Não foi possível verificar a tentativa simultânea no Firebase.");
      error.diagnosticStatus = retryRead.status;
      throw error;
    }
    return confirmedDuplicate(await retryRead.json(), hash);
  }
  if (!writeResponse.ok) {
    const error = new Error(`O Firebase recusou a gravação (${writeResponse.status}).`);
    error.diagnosticStatus = writeResponse.status;
    throw error;
  }
  return { order: panelOrder, duplicate: false };
}

export async function handleOrderRequest(request, env, fetchImpl = fetch, clock = () => new Date()) {
  const corsHeaders = corsFor(request, env);
  if (!corsHeaders) return response(403, { error: "Origem não autorizada." });
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (request.method !== "POST") return response(405, { error: "Método não permitido." }, corsHeaders);
  if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) {
    return response(415, { error: "Envie o pedido em JSON." }, corsHeaders);
  }

  let diagnosticStage = "environment-config";
  try {
    const target = orderTargetForEnvironment(env);
    diagnosticStage = "rate-limit-bindings";
    if (!env.ORDER_IP_LIMITER?.limit || !env.ORDER_PHONE_LIMITER?.limit) {
      throw new Error("Os limitadores de requisições não foram configurados.");
    }
    diagnosticStage = "ip-rate-limit";
    const ipLimit = await env.ORDER_IP_LIMITER.limit({
      key: request.headers.get("CF-Connecting-IP") || "unknown"
    });
    if (!ipLimit.success) {
      return response(429, { error: "Muitas tentativas deste acesso. Aguarde um minuto e tente novamente." }, corsHeaders);
    }
    const declaredLength = Number(request.headers.get("Content-Length") || 0);
    if (declaredLength > MAX_REQUEST_BYTES) throw fail("Pedido muito grande.");
    diagnosticStage = "request-body";
    const bodyText = await readLimitedBody(request);
    let input;
    try {
      input = JSON.parse(bodyText);
    } catch {
      throw fail("O conteúdo do pedido não é um JSON válido.");
    }
    diagnosticStage = "request-validation";
    const order = validateOrderPayload(input);
    diagnosticStage = "phone-rate-limit-hash";
    const phoneKey = await sha256Hex(order.phone.replace(/\D/g, ""));
    diagnosticStage = "phone-rate-limit";
    const phoneLimit = await env.ORDER_PHONE_LIMITER.limit({ key: phoneKey });
    if (!phoneLimit.success) {
      return response(429, { error: "Muitos pedidos vinculados a este telefone. Aguarde um minuto e tente novamente." }, corsHeaders);
    }
    diagnosticStage = "firebase-service-account";
    const serviceAccount = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON || "{}");
    if (serviceAccount.project_id !== DATABASE_PROJECT_ID || !serviceAccount.client_email || !serviceAccount.private_key) {
      throw new Error("A credencial do serviço Firebase está ausente ou pertence a outro projeto.");
    }
    diagnosticStage = "order-idempotency-hash";
    const hash = await requestHash(order);
    const setDiagnosticStage = (stage) => { diagnosticStage = stage; };
    const idToken = await createOrderWriterToken(serviceAccount, order.id, target, fetchImpl, setDiagnosticStage);
    const saved = await saveIdempotently(order, hash, idToken, target, fetchImpl, clock(),
      () => checkAvailability(input.items, PRODUCTS, env), setDiagnosticStage);
    return response(saved.duplicate ? 200 : 201, {
      ok: true,
      duplicate: saved.duplicate,
      pedido: saved.order
    }, corsHeaders);
  } catch (error) {
    if (error.status) return response(error.status, { error: error.message }, corsHeaders);
    if (env.ORDER_ENV === "test") {
      console.error("Order API test failure", {
        stage: diagnosticStage,
        type: error.name || "Error",
        status: Number.isInteger(error.diagnosticStatus) ? error.diagnosticStatus : null
      });
    } else {
      console.error("Falha ao registrar pedido:", error.name || "Error");
    }
    return response(503, {
      error: "Não foi possível confirmar a gravação. Mantenha esta página aberta e tente novamente."
    }, corsHeaders);
  }
}

export default {
  fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/availability") return handleAvailability(request, env, PRODUCTS, DATABASE_URL);
    if (path !== "/order") return new Response("Not found", { status: 404 });
    return handleOrderRequest(request, env);
  }
};
