export function availabilityStore(env) {
  return env.PRODUCT_AVAILABILITY.getByName("pastel-do-chuas");
}

export async function checkAvailability(items, products, env) {
  const blocked = new Set(await availabilityStore(env).unavailable());
  const names = items.filter(item => blocked.has(String(item.productId)))
    .map(item => products[item.productId].nome);
  if (names.length) {
    const error = new Error("Indisponível no momento: " + names.join(", ") + ". Atualize sua sacola.");
    error.status = 422;
    throw error;
  }
}

async function isAdmin(request, databaseUrl, fetchImpl) {
  const token = request.headers.get("Authorization")?.match(/^Bearer ([A-Za-z0-9_.-]+)$/)?.[1];
  if (!token) return false;
  let uid;
  try {
    uid = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).sub;
  } catch { return false; }
  if (typeof uid !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return false;
  // Firebase verifies the token and the existing rule limits this read to its own UID.
  const url = new URL(databaseUrl + "/admins/" + uid + ".json");
  url.searchParams.set("auth", token);
  const permission = await fetchImpl(url, { cache: "no-store" });
  return permission.ok && await permission.json() === true;
}

export async function handleAvailability(request, env, products, databaseUrl, fetchImpl = fetch) {
  const origin = request.headers.get("Origin");
  const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map(item => item.trim());
  if (!origin || !allowed.includes(origin)) return new Response(null, { status: 403 });
  const headers = {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Cache-Control": "no-store",
    "Vary": "Origin"
  };
  const reply = (status, data) => Response.json(data, { status, headers });
  try {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    const store = availabilityStore(env);
    if (request.method === "GET" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      return await store.fetch(request);
    }
    if (request.method === "PUT") {
      if (!await isAdmin(request, databaseUrl, fetchImpl)) return reply(403, { error: "Acesso administrativo necessário." });
      const body = await request.json().catch(() => null);
      // An already-open panel can still submit the previous single-product format.
      const changes = Array.isArray(body?.changes) ? body.changes : [body];
      if (!changes.length || changes.length > Object.keys(products).length ||
          changes.some(change => !change || typeof change.id !== "string" ||
            !Object.hasOwn(products, change.id) || typeof change.available !== "boolean") ||
          new Set(changes.map(change => change.id)).size !== changes.length) {
        return reply(400, { error: "Produto ou disponibilidade inválida." });
      }
      await store.setAvailability(changes);
    } else if (request.method !== "GET") {
      return reply(405, { error: "Método não permitido." });
    }
    const unavailable = await store.unavailable();
    return reply(200, {
      products: Object.entries(products).map(([id, product]) => ({ id, name: product.nome })),
      unavailable
    });
  } catch {
    return reply(503, { error: "Não foi possível consultar ou salvar a disponibilidade." });
  }
}
