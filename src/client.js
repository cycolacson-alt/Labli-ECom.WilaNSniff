import { collection, onSnapshot, query, where } from "firebase/firestore";
import {
  auth,
  db,
  OperationType,
  handleFirestoreError,
  signInWithGoogle,
  signOut,
  onAuthStateChanged,
} from "./firebase.js";
import { ORDER_STATUSES, FREE_SHIPPING_THRESHOLD, SHIPPING_FEE } from "../js/data.js";

// ============================================================================
// Device-Local Helpers (Cart, Saved Guest Details & Client Order Token)
// ============================================================================
const CLIENT_TOKEN_KEY = "wila_sniff_client_token_v2";
const SAVED_PROFILE_KEY = "wila_sniff_saved_profile_v2";
const CART_KEY = "wila_sniff_cart_v2";

function getClientToken() {
  let token = localStorage.getItem(CLIENT_TOKEN_KEY);
  if (!token || token.length < 12) {
    token =
      "ws_" +
      (crypto.randomUUID
        ? crypto.randomUUID().replace(/-/g, "")
        : `${Date.now()}_${Math.random().toString(36).slice(2, 12)}`);
    localStorage.setItem(CLIENT_TOKEN_KEY, token);
  }
  return token;
}

function loadJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

const php = (n) =>
  `₱${Number(n || 0).toLocaleString("en-PH", { maximumFractionDigits: 0 })}`;

const esc = (str) =>
  String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const formatDate = (iso) => {
  try {
    return new Date(iso).toLocaleString("en-PH", {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return iso || "";
  }
};

const statusClass = (status) => {
  const s = (status || "").toLowerCase();
  if (s.includes("pending")) return "status-pending";
  if (s.includes("confirm")) return "status-confirmed";
  if (s.includes("prepar")) return "status-preparing";
  if (s.includes("ship") || s.includes("pickup")) return "status-shipped";
  if (s.includes("complet")) return "status-completed";
  return "status-cancelled";
};

function showToast(message) {
  const region = document.getElementById("toast-region");
  if (!region) return;
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = message;
  region.appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

function triggerBrowserNotification(title, body) {
  if (!("Notification" in window)) return;
  if (Notification.permission === "granted") {
    try {
      new Notification(title, { body, icon: "assets/images/diptyque-orpheon.jpg" });
    } catch {
      // Ignore on unsupported mobile webviews
    }
  }
}

// ============================================================================
// Application State
// ============================================================================
const state = {
  clientToken: getClientToken(),
  storeConfig: {
    storeName: "Wila & Sniff.",
    adminClaimed: false,
    shippingFee: SHIPPING_FEE,
    freeShippingThreshold: FREE_SHIPPING_THRESHOLD,
  },
  products: [],
  paymentOptions: [],
  cart: loadJson(CART_KEY, []),
  savedCustomer: loadJson(SAVED_PROFILE_KEY, null),
  clientOrders: [],
  clientNotifications: [],
  seenNotifIds: new Set(),

  // Admin state
  firebaseUser: null,
  adminClaimed: false,
  isAdmin: false,
  adminSettings: null,
  adminProducts: [],
  adminPayments: [],
  adminOrders: [],
  adminNotifications: [],
  seenAdminNotifIds: new Set(),
  authError: null,

  // UI filters
  view: "shop",
  adminTab: "dashboard",
  filter: "All",
  search: "",
  sort: "featured",
  adminOrderSearch: "",
  adminOrderStatus: "All",
  adminInventorySearch: "",
};

let unsubAdminOrders = null;
let unsubAdminNotifs = null;
let customerPollTimer = null;

function saveCart() {
  localStorage.setItem(CART_KEY, JSON.stringify(state.cart));
}

function saveCustomerProfile(profile) {
  state.savedCustomer = profile;
  if (profile) localStorage.setItem(SAVED_PROFILE_KEY, JSON.stringify(profile));
  else localStorage.removeItem(SAVED_PROFILE_KEY);
}

async function apiFetch(url, options = {}) {
  const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
  if (options.auth && state.firebaseUser) {
    const token = await state.firebaseUser.getIdToken();
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(url, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

// ============================================================================
// Data Loading & Real-Time Subscriptions
// ============================================================================
async function loadStorefront() {
  try {
    const data = await apiFetch("/api/storefront");
    state.storeConfig = data.storeConfig || state.storeConfig;
    state.products = data.products || [];
    state.paymentOptions = data.paymentOptions || [];
    renderAll();
  } catch (err) {
    console.error("loadStorefront error:", err);
    showToast("Could not load catalog. Please refresh.");
  }
}

async function loadCustomerOrdersAndNotifs(notifyNew = false) {
  try {
    const [ordRes, notifRes] = await Promise.all([
      apiFetch(`/api/orders/history?clientToken=${encodeURIComponent(state.clientToken)}`),
      apiFetch(`/api/notifications/customer?clientToken=${encodeURIComponent(state.clientToken)}`),
    ]);
    state.clientOrders = ordRes.orders || [];
    const incoming = notifRes.notifications || [];

    if (notifyNew) {
      for (const n of incoming) {
        if (!n.read && !state.seenNotifIds.has(n.id)) {
          showToast(`🔔 ${n.title}`);
          triggerBrowserNotification(n.title, n.message);
        }
      }
    }
    incoming.forEach((n) => state.seenNotifIds.add(n.id));
    state.clientNotifications = incoming;
    renderHeaderAndSavedBanner();
    if (state.view === "orders") renderClientOrders();
    if (document.getElementById("notifications-dialog")?.open) renderNotificationsDialog();
  } catch {
    // Silent retry on next poll
  }
}

function cleanupAdminListeners() {
  unsubAdminOrders?.();
  unsubAdminOrders = null;
  unsubAdminNotifs?.();
  unsubAdminNotifs = null;
}

function attachAdminRealtimeListeners() {
  cleanupAdminListeners();
  if (!state.firebaseUser || !state.isAdmin) return;

  let initialNotifSnapshot = true;
  unsubAdminNotifs = onSnapshot(
    query(collection(db, "notifications"), where("audience", "==", "admin")),
    (snap) => {
      const list = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""))
        .slice(0, 40);

      if (!initialNotifSnapshot) {
        for (const n of list) {
          if (!n.read && !state.seenAdminNotifIds.has(n.id)) {
            showToast(`🔔 ${n.title}`);
            triggerBrowserNotification(n.title, n.message);
          }
        }
      }
      list.forEach((n) => state.seenAdminNotifIds.add(n.id));
      initialNotifSnapshot = false;
      state.adminNotifications = list;
      renderHeaderAndSavedBanner();
      if (state.view === "admin") renderAdmin();
      if (document.getElementById("notifications-dialog")?.open) renderNotificationsDialog();
    },
    (err) => {
      handleFirestoreError(err, OperationType.LIST, "notifications");
    }
  );

  unsubAdminOrders = onSnapshot(
    collection(db, "orders"),
    (snap) => {
      state.adminOrders = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
      if (state.view === "admin") renderAdmin();
    },
    (err) => {
      handleFirestoreError(err, OperationType.LIST, "orders");
    }
  );
}

async function syncAdminSession() {
  if (!state.firebaseUser) {
    cleanupAdminListeners();
    state.isAdmin = false;
    state.adminSettings = null;
    renderAll();
    return;
  }

  try {
    const status = await apiFetch("/api/admin/status", { auth: true });
    state.adminClaimed = status.adminClaimed;
    state.isAdmin = status.isAdmin;
    state.adminSettings = status.adminSettings || null;

    if (state.isAdmin) {
      const boot = await apiFetch("/api/admin/bootstrap", { auth: true });
      state.adminSettings = boot.adminSettings;
      state.adminProducts = boot.products || [];
      state.adminPayments = boot.paymentOptions || [];
      state.adminOrders = boot.orders || [];
      state.adminNotifications = boot.notifications || [];
      state.adminNotifications.forEach((n) => state.seenAdminNotifIds.add(n.id));
      attachAdminRealtimeListeners();
    } else {
      cleanupAdminListeners();
    }
    renderAll();
  } catch (err) {
    console.error("syncAdminSession error:", err);
    showToast(err.message);
    renderAll();
  }
}

// ============================================================================
// Cart Logic
// ============================================================================
function getCartDetails() {
  const items = [];
  let subtotal = 0;
  let hasPreOrder = false;

  for (const c of state.cart) {
    const p = state.products.find((prod) => prod.id === c.productId);
    if (!p) continue;
    const lineTotal = p.price * c.qty;
    subtotal += lineTotal;
    if (p.format === "Pre-Order") hasPreOrder = true;
    items.push({ ...p, qty: c.qty, lineTotal });
  }

  const shippingFee =
    items.length === 0 ? 0 : subtotal >= FREE_SHIPPING_THRESHOLD ? 0 : SHIPPING_FEE;
  const total = subtotal + shippingFee;
  const count = items.reduce((acc, i) => acc + i.qty, 0);

  return { items, subtotal, shippingFee, total, count, hasPreOrder };
}

function addToCart(productId, qty = 1) {
  const product = state.products.find((p) => p.id === productId);
  if (!product || !product.active || product.stock <= 0) {
    return { ok: false, message: "This scent is currently out of stock." };
  }
  const existing = state.cart.find((c) => c.productId === productId);
  const desiredQty = (existing ? existing.qty : 0) + qty;
  if (desiredQty > product.stock) {
    return { ok: false, message: `Only ${product.stock} left in stock for ${product.name}.` };
  }
  if (existing) existing.qty = desiredQty;
  else state.cart.push({ productId, qty });
  saveCart();
  renderAll();
  return { ok: true, message: `Added ${product.name} to your bag.` };
}

function updateCartQty(productId, delta) {
  const item = state.cart.find((c) => c.productId === productId);
  const product = state.products.find((p) => p.id === productId);
  if (!item || !product) return;
  const nextQty = item.qty + delta;
  if (nextQty <= 0) state.cart = state.cart.filter((c) => c.productId !== productId);
  else if (nextQty <= product.stock) item.qty = nextQty;
  saveCart();
  renderAll();
}

function removeFromCart(productId) {
  state.cart = state.cart.filter((c) => c.productId !== productId);
  saveCart();
  renderAll();
}

// ============================================================================
// Modern Web Guidance: Dialog Light-Dismiss Fallback & Form ARIA Sync
// ============================================================================
function initDialogFallbacks() {
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      );
    };
    for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener("pointerdown", (e) => {
        pressedOutside = outside(e, dialog);
      });
      dialog.addEventListener("pointerup", (e) => {
        if (pressedOutside && outside(e, dialog)) dialog.close();
      });
    }
  }

  document.addEventListener("click", (e) => {
    const closeBtn = e.target.closest("[data-close-dialog]");
    if (closeBtn) {
      const id = closeBtn.getAttribute("data-close-dialog");
      document.getElementById(id)?.close();
    }
  });
}

function initFormAriaSync() {
  const supportsUserInvalid = CSS.supports("selector(:user-invalid)");
  const dirtyMap = new WeakMap();

  const linkError = (el, shown) => {
    const errorId = el.dataset.error;
    if (!errorId) return;
    const ids = (el.getAttribute("aria-describedby") || "")
      .split(/\s+/)
      .filter((id) => id && id !== errorId);
    if (shown) ids.push(errorId);
    if (ids.length) el.setAttribute("aria-describedby", ids.join(" "));
    else el.removeAttribute("aria-describedby");
  };

  const sync = (el) => {
    if (!el || !el.matches?.("input, select, textarea")) return;
    let invalid = false;
    if (supportsUserInvalid) invalid = el.matches(":user-invalid");
    else {
      const d = dirtyMap.get(el);
      invalid = Boolean(d?.touched && !el.validity.valid);
      el.classList.toggle("user-invalid-fallback", invalid);
    }
    el.setAttribute("aria-invalid", invalid ? "true" : "false");
    linkError(el, invalid);
  };

  document.querySelectorAll("input, select, textarea").forEach((el) => {
    el.setAttribute("aria-invalid", "false");
  });

  document.addEventListener(
    "blur",
    (e) => {
      if (!supportsUserInvalid && e.target.matches?.("input, select, textarea")) {
        dirtyMap.set(e.target, { touched: true });
      }
      sync(e.target);
    },
    true
  );
  document.addEventListener("input", (e) => {
    if (e.target.hasAttribute?.("aria-invalid")) sync(e.target);
  });
  document.addEventListener(
    "invalid",
    (e) => {
      if (!supportsUserInvalid) dirtyMap.set(e.target, { touched: true });
      sync(e.target);
    },
    true
  );
}

// ============================================================================
// Views & Rendering
// ============================================================================
function setView(viewName) {
  state.view = viewName;
  for (const sec of document.querySelectorAll(".view-section")) {
    const active = sec.id === `view-${viewName}`;
    sec.hidden = !active;
    sec.classList.toggle("is-active", active);
  }
  for (const btn of document.querySelectorAll("[data-view]")) {
    btn.classList.toggle("is-active", btn.getAttribute("data-view") === viewName);
  }
  window.scrollTo({ top: 0, behavior: "smooth" });
  renderAll();
}

function setAdminTab(tabName) {
  state.adminTab = tabName;
  for (const btn of document.querySelectorAll("[data-admin-tab]")) {
    btn.classList.toggle("is-active", btn.getAttribute("data-admin-tab") === tabName);
  }
  for (const panel of document.querySelectorAll(".admin-panel")) {
    const active = panel.id === `admin-panel-${tabName}`;
    panel.hidden = !active;
    panel.classList.toggle("is-active", active);
  }
}

function getActiveNotifications() {
  if (state.isAdmin && state.view === "admin") {
    return { mode: "admin", list: state.adminNotifications };
  }
  if (state.isAdmin) {
    // Combine admin + customer unread count when owner is browsing
    const merged = [...state.adminNotifications, ...state.clientNotifications].sort((a, b) =>
      (b.createdAt || "").localeCompare(a.createdAt || "")
    );
    return { mode: "both", list: merged };
  }
  return { mode: "customer", list: state.clientNotifications };
}

function renderHeaderAndSavedBanner() {
  const cart = getCartDetails();
  document.getElementById("header-cart-count").textContent = cart.count;
  document.getElementById("mob-cart-count").textContent = cart.count;
  document.getElementById("desktop-orders-count").textContent = state.clientOrders.length;

  const { list } = getActiveNotifications();
  const unread = list.filter((n) => !n.read).length;
  const bellBadge = document.getElementById("header-notif-count");
  if (bellBadge) {
    bellBadge.textContent = unread;
    bellBadge.hidden = unread === 0;
  }

  const bannerWrap = document.getElementById("saved-profile-banner-wrap");
  if (state.savedCustomer?.name) {
    bannerWrap.hidden = false;
    document.getElementById("saved-profile-name").textContent = state.savedCustomer.name;
  } else {
    bannerWrap.hidden = true;
  }
}

function renderNotificationsDialog() {
  const { mode, list } = getActiveNotifications();
  const body = document.getElementById("notifications-dialog-body");
  const sub = document.getElementById("notifications-dialog-sub");
  sub.textContent =
    mode === "admin"
      ? "Live store owner alerts for new orders, pre-orders, and low-stock items."
      : "Live updates on your orders and store events.";

  const permSupported = "Notification" in window;
  const permState = permSupported ? Notification.permission : "unsupported";
  const permBanner =
    permSupported && permState !== "granted"
      ? `<div class="saved-notice" style="background:var(--bg-tint); color:var(--mauve-900); margin-bottom:0.9rem;">
          <span>Enable device alerts to get notified instantly</span>
          <button type="button" class="btn btn-sm btn-primary" id="enable-browser-notifs-btn">Enable Alerts</button>
        </div>`
      : permState === "granted"
      ? `<div class="saved-notice" style="margin-bottom:0.9rem;"><span>✓ Device browser notifications enabled</span></div>`
      : "";

  if (list.length === 0) {
    body.innerHTML =
      permBanner +
      `<div class="empty-state"><h3>No notifications yet</h3><p>Important order and inventory alerts will appear here in real time.</p></div>`;
  } else {
    body.innerHTML =
      permBanner +
      `<div class="notif-list">` +
      list
        .map((n) => {
          const badge =
            n.type === "low_stock"
              ? `<span class="badge badge-out">Stock</span>`
              : n.type === "preorder"
              ? `<span class="badge badge-preorder">Pre-Order</span>`
              : n.audience === "admin"
              ? `<span class="badge badge-decant">Admin</span>`
              : `<span class="badge badge-onhand">Order</span>`;
          return `
            <article class="notif-item ${n.read ? "" : "is-unread"}">
              <div class="notif-item-head">
                <div style="display:flex; align-items:center; gap:0.45rem; flex-wrap:wrap;">
                  ${badge}
                  <strong>${esc(n.title)}</strong>
                </div>
                <span class="muted-text" style="font-size:0.74rem;">${esc(formatDate(n.createdAt))}</span>
              </div>
              <p class="notif-item-msg">${esc(n.message)}</p>
            </article>
          `;
        })
        .join("") +
      `</div>`;
  }

  body.querySelector("#enable-browser-notifs-btn")?.addEventListener("click", async () => {
    try {
      const res = await Notification.requestPermission();
      if (res === "granted") {
        showToast("Device notifications enabled!");
        triggerBrowserNotification("Wila & Sniff. Alerts Active", "You will now receive instant order and store alerts.");
      } else {
        showToast("Browser notification permission was not granted.");
      }
      renderNotificationsDialog();
    } catch {
      showToast("Unable to enable browser notifications on this device.");
    }
  });
}

function getFilteredProducts() {
  let list = state.products.filter((p) => p.active !== false);
  if (state.filter !== "All") {
    list = list.filter((p) => {
      if (state.filter === "On-Hand") return p.format === "On-Hand";
      if (state.filter === "Pre-Order") return p.format === "Pre-Order";
      if (state.filter === "Decants") return p.format === "Decant" || p.category === "Decants";
      return p.category === state.filter;
    });
  }
  const q = state.search.trim().toLowerCase();
  if (q) {
    list = list.filter((p) =>
      [p.brand, p.name, p.category, p.format, p.size, ...(p.notes || []), ...(p.accords || []).map((a) => a.label)]
        .join(" ")
        .toLowerCase()
        .includes(q)
    );
  }
  if (state.sort === "price-asc") list.sort((a, b) => a.price - b.price);
  else if (state.sort === "price-desc") list.sort((a, b) => b.price - a.price);
  else if (state.sort === "stock-desc") list.sort((a, b) => b.stock - a.stock);
  else list.sort((a, b) => Number(Boolean(b.featured)) - Number(Boolean(a.featured)));
  return list;
}

function renderCatalog() {
  const grid = document.getElementById("product-grid");
  const label = document.getElementById("catalog-count-label");
  const products = getFilteredProducts();

  label.textContent = `Showing ${products.length} authentic fragrance${products.length === 1 ? "" : "s"}`;

  if (products.length === 0) {
    grid.innerHTML = `<div class="empty-state" style="grid-column: 1 / -1;"><h3>No matching fragrances found</h3><p>Try clearing your search or selecting another category filter.</p></div>`;
    return;
  }

  grid.innerHTML = products
    .map((p) => {
      const formatBadge =
        p.format === "Pre-Order"
          ? `<span class="badge badge-preorder">Pre-Order</span>`
          : p.format === "Decant"
          ? `<span class="badge badge-decant">10ml Decant</span>`
          : `<span class="badge badge-onhand">On-Hand</span>`;
      const stockBadge =
        p.stock <= 0
          ? `<span class="badge badge-out">Sold Out</span>`
          : p.stock <= 3
          ? `<span class="badge badge-low">Only ${p.stock} left</span>`
          : "";
      const topAccords = (p.accords || [])
        .slice(0, 3)
        .map((a) => `<span class="accord-pill">${esc(a.label)}</span>`)
        .join("");

      return `
        <article class="product-card">
          <div class="product-media" data-open-product="${esc(p.id)}">
            <img src="${esc(p.image)}" alt="${esc(p.brand)} ${esc(p.name)}" loading="lazy">
            <div class="badge-row">${formatBadge}${stockBadge}</div>
          </div>
          <div class="product-body">
            <span class="product-brand">${esc(p.brand)}</span>
            <h3 class="product-name" data-open-product="${esc(p.id)}">${esc(p.name)}</h3>
            <div class="product-size">${esc(p.size)}${p.eta ? ` • ${esc(p.eta)}` : ""}</div>
            <div class="accord-chips">${topAccords}</div>
            <div class="product-footer">
              <div class="price-stock-row">
                <span class="product-price">${php(p.price)}</span>
                <span class="product-stock">${p.stock > 0 ? `${p.stock} in stock` : "Out of stock"}</span>
              </div>
              <div class="product-card-actions">
                <button type="button" class="btn btn-primary btn-sm" data-add-cart="${esc(p.id)}" ${p.stock <= 0 ? "disabled" : ""}>
                  ${p.stock > 0 ? "Add to Bag" : "Sold Out"}
                </button>
                <button type="button" class="btn btn-outline btn-sm" data-open-product="${esc(p.id)}">Notes</button>
              </div>
            </div>
          </div>
        </article>
      `;
    })
    .join("");
}

function openProductDialog(productId) {
  const p = state.products.find((x) => x.id === productId);
  if (!p) return;

  document.getElementById("product-dialog-title").textContent = `${p.brand} — ${p.name}`;
  const body = document.getElementById("product-dialog-body");
  const accordsHtml = (p.accords || [])
    .map((a) => `<div class="accord-bar" style="width:${Math.max(40, a.pct)}%; background:${esc(a.color)};">${esc(a.label)}</div>`)
    .join("");
  const notesHtml = (p.notes || []).map((n) => `<span class="accord-pill">${esc(n)}</span>`).join("");

  body.innerHTML = `
    <div class="pd-grid">
      <div><img src="${esc(p.image)}" alt="${esc(p.brand)} ${esc(p.name)}" class="pd-image"></div>
      <div>
        <div class="badge-row" style="position:static; margin-bottom:0.65rem;">
          <span class="badge ${p.format === "Pre-Order" ? "badge-preorder" : p.format === "Decant" ? "badge-decant" : "badge-onhand"}">${esc(p.format)}</span>
          <span class="badge badge-onhand">${esc(p.category)}</span>
        </div>
        <div class="product-size" style="font-size:0.88rem;">${esc(p.size)}</div>
        <div class="product-price" style="font-size:1.55rem; margin:0.25rem 0 0.7rem;">${php(p.price)}</div>
        ${
          p.format === "Pre-Order"
            ? `<p style="padding:0.55rem 0.75rem; background:var(--bg-tint); border-radius:8px; font-size:0.82rem; color:var(--mauve-900); margin:0 0 0.75rem;"><strong>Pre-Order Notice:</strong> ${esc(p.eta || "ETA 2–3 weeks • Minimum 50% down payment required to reserve.")}</p>`
            : ""
        }
        <p style="margin:0 0 0.75rem; color:var(--ink-muted); font-size:0.92rem;">${esc(p.description)}</p>
        <div class="pd-stats">
          <div><strong>${esc(p.longevity || "7 h")}</strong><span>Longevity</span></div>
          <div><strong>${esc(p.sillage || "Strong")}</strong><span>Sillage</span></div>
          <div><strong>${p.dayPct || 65}% Day</strong><span>Wear Profile</span></div>
        </div>
        <div class="accords-block"><h2>Main Accords</h2>${accordsHtml}</div>
        <div class="accords-block"><h2>Key Fragrance Notes</h2><div class="accord-chips">${notesHtml}</div></div>
        <div style="display:flex; align-items:center; justify-content:space-between; gap:0.75rem; margin-top:1.1rem;">
          <span class="product-stock" style="font-size:0.86rem;"><strong>${p.stock}</strong> available</span>
          <button type="button" class="btn btn-primary" id="pd-add-to-bag" ${p.stock <= 0 ? "disabled" : ""}>
            ${p.stock > 0 ? "Add to Shopping Bag" : "Out of Stock"}
          </button>
        </div>
      </div>
    </div>
  `;

  body.querySelector("#pd-add-to-bag")?.addEventListener("click", () => {
    const res = addToCart(p.id, 1);
    showToast(res.message);
    if (res.ok) document.getElementById("product-dialog").close();
  });

  document.getElementById("product-dialog").showModal();
}

function openCartDialog() {
  renderCartDialog();
  document.getElementById("cart-dialog").showModal();
}

function renderCartDialog() {
  const cart = getCartDetails();
  const body = document.getElementById("cart-dialog-body");
  const foot = document.getElementById("cart-dialog-foot");

  if (cart.items.length === 0) {
    body.innerHTML = `<div class="empty-state"><h3>Your shopping bag is empty</h3><p>Browse our authentic niche, designer, Middle Eastern perfumes and 10ml decants to get started.</p></div>`;
    foot.innerHTML = `<button type="button" class="btn btn-primary btn-block" data-close-dialog="cart-dialog">Browse Perfumes</button>`;
    return;
  }

  const remainingForFree = Math.max(0, FREE_SHIPPING_THRESHOLD - cart.subtotal);
  const shipBanner =
    remainingForFree === 0
      ? `<div class="saved-notice" style="margin-bottom:0.85rem;"><span>✓ You unlocked Free Shipping!</span></div>`
      : `<div style="padding:0.55rem 0.85rem; margin-bottom:0.85rem; background:var(--bg-tint); border-radius:8px; font-size:0.82rem; color:var(--mauve-900);">Add <strong>${php(remainingForFree)}</strong> more for Free Shipping.</div>`;

  body.innerHTML =
    shipBanner +
    cart.items
      .map(
        (item) => `
      <div class="cart-item">
        <img src="${esc(item.image)}" alt="${esc(item.name)}">
        <div class="cart-item-info">
          <strong>${esc(item.brand)} ${esc(item.name)}</strong>
          <div class="product-size" style="margin:0.1rem 0;">${esc(item.size)} • ${php(item.price)}</div>
          <button type="button" class="link-btn-sm" data-cart-remove="${esc(item.id)}">Remove</button>
        </div>
        <div style="text-align:right;">
          <div class="stepper">
            <button type="button" data-cart-dec="${esc(item.id)}" aria-label="Decrease quantity">−</button>
            <span>${item.qty}</span>
            <button type="button" data-cart-inc="${esc(item.id)}" aria-label="Increase quantity">+</button>
          </div>
          <div style="font-weight:700; font-size:0.88rem; margin-top:0.35rem; color:var(--mauve-900);">${php(item.lineTotal)}</div>
        </div>
      </div>
    `
      )
      .join("");

  foot.innerHTML = `
    <div class="cart-summary-lines">
      <div class="cart-summary-row"><span>Subtotal (${cart.count} item${cart.count > 1 ? "s" : ""})</span><strong>${php(cart.subtotal)}</strong></div>
      <div class="cart-summary-row"><span>Shipping</span><strong>${cart.shippingFee === 0 ? "FREE" : php(cart.shippingFee)}</strong></div>
      <div class="cart-summary-row is-total"><span>Total</span><span>${php(cart.total)}</span></div>
    </div>
    <button type="button" class="btn btn-primary btn-block" id="proceed-checkout-btn">Proceed to Guest Checkout →</button>
  `;

  foot.querySelector("#proceed-checkout-btn")?.addEventListener("click", () => {
    document.getElementById("cart-dialog").close();
    openCheckoutDialog();
  });
}

function openCheckoutDialog() {
  const cart = getCartDetails();
  if (cart.items.length === 0) {
    showToast("Add at least one scent to your bag first.");
    return;
  }

  document.getElementById("checkout-order-summary").innerHTML = `
    <div style="display:flex; justify-content:space-between; margin-bottom:0.35rem;">
      <strong>Order Summary (${cart.count} item${cart.count > 1 ? "s" : ""})</strong>
      <strong style="color:var(--mauve-700);">${php(cart.total)}</strong>
    </div>
    <div style="color:var(--ink-muted); font-size:0.8rem;">
      ${cart.items.map((i) => `${i.qty}× ${esc(i.brand)} ${esc(i.name)}`).join(" • ")}
      ${cart.shippingFee === 0 ? " • Free Shipping" : ` • +${php(cart.shippingFee)} Shipping`}
    </div>
    ${
      cart.hasPreOrder
        ? `<div style="margin-top:0.45rem; color:var(--mauve-700); font-size:0.78rem; font-weight:600;">★ Includes Pre-Order item: Minimum 50% down payment (${php(Math.ceil(cart.total * 0.5))}) required to reserve.</div>`
        : ""
    }
  `;

  const saved = state.savedCustomer;
  const savedNotice = document.getElementById("checkout-saved-notice");
  if (saved) {
    savedNotice.hidden = false;
    document.getElementById("checkout-name").value = saved.name || "";
    document.getElementById("checkout-address").value = saved.address || "";
    document.getElementById("checkout-contact").value = saved.contact || "";
  } else {
    savedNotice.hidden = true;
  }

  renderCheckoutPaymentOptions(saved?.paymentMethodId);
  const dialog = document.getElementById("checkout-dialog");
  dialog.showModal();
  const bodyEl = dialog.querySelector(".dialog-body");
  if (bodyEl) bodyEl.scrollTop = 0;
}

function renderCheckoutPaymentOptions(preferredId) {
  const container = document.getElementById("checkout-payment-options");
  const activePayments = state.paymentOptions.filter((pm) => pm.enabled);
  if (activePayments.length === 0) {
    container.innerHTML = `<p class="muted-text">No payment options are currently enabled by the store admin.</p>`;
    return;
  }
  const defaultId = activePayments.find((p) => p.id === preferredId)?.id || activePayments[0].id;
  container.innerHTML = activePayments
    .map(
      (pm) => `
      <label class="payment-radio-card">
        <input type="radio" name="paymentMethodId" value="${esc(pm.id)}" ${pm.id === defaultId ? "checked" : ""} required>
        <div>
          <strong>${esc(pm.name)}</strong>
          <small>${esc(pm.subtitle)}</small>
          <div class="payment-instructions">${esc(pm.instructions)}</div>
        </div>
      </label>
    `
    )
    .join("");
}

function showOrderSuccessDialog(order) {
  document.getElementById("order-success-body").innerHTML = `
    <p style="margin-top:0;">Thank you, <strong>${esc(order.customer.name)}</strong>! Your order is confirmed and saved to your order history—our Store Admin has been notified.</p>
    <div class="checkout-summary-box">
      <div><strong>Order ID:</strong> ${esc(order.orderCode || order.id)}</div>
      <div><strong>Payment Option:</strong> ${esc(order.paymentMethodName)}</div>
      <div><strong>Delivery Address:</strong> ${esc(order.customer.address)}</div>
      <div><strong>Contact:</strong> ${esc(order.customer.contact)}</div>
      <div style="margin-top:0.45rem; font-size:1rem;"><strong>Total: ${php(order.total)}</strong></div>
    </div>
    <p class="muted-text" style="margin-bottom:0;">You will receive live notifications here whenever your order status updates.</p>
  `;
  document.getElementById("order-success-dialog").showModal();
}

function renderClientOrders() {
  const savedContainer = document.getElementById("saved-customer-card-container");
  if (state.savedCustomer) {
    savedContainer.innerHTML = `
      <div class="saved-profile-banner" style="margin-top:0; margin-bottom:1.25rem;">
        <div>
          <strong>Saved Re-Order Profile:</strong> ${esc(state.savedCustomer.name)} • ${esc(state.savedCustomer.contact)}<br>
          <span class="muted-text">${esc(state.savedCustomer.address)}</span>
        </div>
        <button type="button" class="btn btn-sm btn-outline" id="orders-clear-saved">Forget Saved Info</button>
      </div>
    `;
    savedContainer.querySelector("#orders-clear-saved")?.addEventListener("click", () => {
      saveCustomerProfile(null);
      showToast("Saved customer details cleared.");
      renderAll();
    });
  } else {
    savedContainer.innerHTML = "";
  }

  const list = document.getElementById("client-orders-list");
  if (state.clientOrders.length === 0) {
    list.innerHTML = `<div class="empty-state"><h3>No orders yet</h3><p>Place an order via Guest Checkout and your live purchase history will appear here.</p></div>`;
    return;
  }

  list.innerHTML = state.clientOrders
    .map(
      (o) => `
      <article class="order-card">
        <div class="order-card-head">
          <div>
            <span class="order-id">${esc(o.orderCode || o.id)}</span>
            <span class="order-date">${esc(formatDate(o.createdAt))}</span>
          </div>
          <span class="status-badge ${statusClass(o.status)}">${esc(o.status)}</span>
        </div>
        <div class="order-items-mini">
          ${(o.items || [])
            .map(
              (item) => `
            <div class="order-item-row">
              <img src="${esc(item.image)}" alt="${esc(item.name)}">
              <div class="order-item-info">
                <strong>${esc(item.brand)} ${esc(item.name)}</strong>
                <span>${esc(item.size)} • Qty ${item.qty} × ${php(item.price)}</span>
              </div>
              <strong>${php(item.price * item.qty)}</strong>
            </div>
          `
            )
            .join("")}
        </div>
        <div class="order-card-foot">
          <div class="order-delivery-meta">
            <strong>${esc(o.customer?.name)}</strong> (${esc(o.customer?.contact)})<br>
            ${esc(o.customer?.address)} • Paid via <strong>${esc(o.paymentMethodName)}</strong>
          </div>
          <div style="display:flex; align-items:center; gap:0.85rem;">
            <strong style="font-size:1.05rem; color:var(--mauve-900);">${php(o.total)}</strong>
            <button type="button" class="btn btn-secondary btn-sm" data-reorder="${esc(o.id)}">Re-Order</button>
          </div>
        </div>
      </article>
    `
    )
    .join("");
}

// ============================================================================
// Single Admin Panel (Google Sign-In + 1st-Setup Claim + Live Sync)
// ============================================================================
function renderAdmin() {
  const gate = document.getElementById("admin-login-gate");
  const workspace = document.getElementById("admin-workspace");

  if (!state.firebaseUser || !state.isAdmin) {
    gate.hidden = false;
    workspace.hidden = true;
    renderAdminGate();
    return;
  }

  gate.hidden = true;
  workspace.hidden = false;

  const orders = state.adminOrders;
  const products = state.adminProducts;
  const validOrders = orders.filter((o) => o.status !== "Cancelled");
  const totalRevenue = validOrders.reduce((s, o) => s + (o.total || 0), 0);
  const pendingCount = orders.filter((o) => o.status === "Pending").length;
  const lowStockItems = products.filter((p) => p.stock <= 3);
  const totalUnits = products.reduce((s, p) => s + (p.stock || 0), 0);

  document.getElementById("admin-pending-badge").textContent = pendingCount;
  const ownerEmailEl = document.getElementById("admin-owner-email");
  if (ownerEmailEl && state.adminSettings) {
    ownerEmailEl.textContent = `Admin: ${state.adminSettings.adminEmail} • Alerts: ${state.adminSettings.notificationEmail}`;
  }

  const notifInput = document.getElementById("admin-notif-email-input");
  if (notifInput && state.adminSettings && document.activeElement !== notifInput) {
    notifInput.value = state.adminSettings.notificationEmail || state.adminSettings.adminEmail || "";
  }

  document.getElementById("admin-kpi-grid").innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">Total Sales (Active)</div>
      <div class="kpi-value">${php(totalRevenue)}</div>
      <div class="kpi-sub">${validOrders.length} active order(s)</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Pending Orders</div>
      <div class="kpi-value">${pendingCount}</div>
      <div class="kpi-sub">Needs owner confirmation</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Total Bottles / Stock</div>
      <div class="kpi-value">${totalUnits}</div>
      <div class="kpi-sub">Across ${products.length} fragrances</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Low Stock Alerts</div>
      <div class="kpi-value" style="color:${lowStockItems.length ? "var(--danger)" : "var(--success)"};">${lowStockItems.length}</div>
      <div class="kpi-sub">Items with 3 or fewer units</div>
    </div>
  `;

  const lowStockEl = document.getElementById("admin-low-stock-list");
  lowStockEl.innerHTML =
    lowStockItems.length === 0
      ? `<p class="muted-text">All perfumes are comfortably stocked.</p>`
      : lowStockItems
          .map(
            (p) => `
          <div class="alert-row">
            <div>
              <strong>${esc(p.brand)} ${esc(p.name)}</strong>
              <div class="muted-text">${esc(p.size)} • <strong style="color:var(--danger);">${p.stock} left</strong></div>
            </div>
            <button type="button" class="btn btn-sm btn-secondary" data-restock="${esc(p.id)}">+5 Restock</button>
          </div>
        `
          )
          .join("");

  document.getElementById("admin-recent-orders-list").innerHTML =
    orders.length === 0
      ? `<p class="muted-text">No customer orders received yet.</p>`
      : orders
          .slice(0, 5)
          .map(
            (o) => `
          <div class="alert-row">
            <div>
              <strong>${esc(o.orderCode || o.id)}</strong> — ${esc(o.customer?.name)}
              <div class="muted-text">${(o.items || []).length} item(s) • ${esc(o.paymentMethodName)} • ${php(o.total)}</div>
            </div>
            <span class="status-badge ${statusClass(o.status)}">${esc(o.status)}</span>
          </div>
        `
          )
          .join("");

  renderAdminOrdersTable();
  renderAdminInventoryTable();
  renderAdminPayments();
}

function renderAdminGate() {
  const card = document.getElementById("admin-gate-content");
  const isEmbedded = window.self !== window.top;
  const standaloneHref = window.location.href.replace("127.0.0.1", "localhost");

  if (!state.firebaseUser) {
    card.innerHTML = `
      <p class="eyebrow">Single Store Owner Access</p>
      <h1 id="admin-heading" class="page-title">Admin Sign-In</h1>
      <p class="page-subtitle">
        ${
          state.storeConfig.adminClaimed
            ? "Sign in with the registered Wila & Sniff. Store Admin Google account to manage orders, stocks, payments, and live alerts."
            : "First-time setup: The first Google account to sign in and claim Admin becomes the sole Store Owner of Wila & Sniff."
        }
      </p>
      ${state.authError ? `<div class="login-error-banner" role="alert">${esc(state.authError)}</div>` : ""}
      <button type="button" class="btn btn-primary btn-block" id="google-admin-signin-btn" style="margin-top:1.25rem;">
        Sign in with Google
      </button>
      ${
        isEmbedded || state.authError
          ? `<div style="margin-top:0.85rem; text-align:center;"><a href="${esc(standaloneHref)}" target="_blank" rel="noopener noreferrer" class="link-btn-sm">Open in Browser to Sign In</a></div>`
          : ""
      }
    `;

    card.querySelector("#google-admin-signin-btn")?.addEventListener("click", async () => {
      state.authError = null;
      try {
        await signInWithGoogle();
      } catch (err) {
        const code = err?.code || "";
        if (
          code === "auth/popup-blocked" ||
          code === "auth/popup-closed-by-user" ||
          code === "auth/cancelled-popup-request" ||
          code === "auth/unauthorized-domain"
        ) {
          state.authError = "Sign-in popup was blocked or closed. Use the link below to open in a browser tab.";
        } else {
          state.authError = err?.message || "Unable to sign in with Google.";
        }
        renderAdminGate();
      }
    });
    return;
  }

  // Signed in, but Admin not yet claimed -> 1st-Setup Single Admin Claim!
  if (!state.adminClaimed) {
    card.innerHTML = `
      <p class="eyebrow">First-Time Store Owner Setup</p>
      <h1 id="admin-heading" class="page-title">Claim Single Store Admin</h1>
      <p class="page-subtitle">
        Signed in as <strong>${esc(state.firebaseUser.email)}</strong>. No Store Admin is registered yet—claim this store so only your account can manage Wila &amp; Sniff.
      </p>
      <form id="claim-admin-form" style="margin-top:1.1rem;" novalidate>
        <div class="field">
          <label for="claim-notif-email">Notification Email (for Order &amp; Stock Alerts)</label>
          <input type="email" id="claim-notif-email" required value="${esc(state.firebaseUser.email || "")}">
        </div>
        <button type="submit" class="btn btn-primary btn-block">Claim as Single Store Admin</button>
      </form>
      <button type="button" class="btn btn-ghost btn-block" id="gate-signout-btn" style="margin-top:0.5rem;">Sign out &amp; switch Google account</button>
    `;

    card.querySelector("#claim-admin-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const email = document.getElementById("claim-notif-email").value.trim();
      try {
        await apiFetch("/api/admin/claim", {
          method: "POST",
          auth: true,
          body: JSON.stringify({ notificationEmail: email }),
        });
        showToast("Store Admin claimed! Welcome to Wila & Sniff. Console.");
        await loadStorefront();
        await syncAdminSession();
      } catch (err) {
        showToast(err.message);
      }
    });

    card.querySelector("#gate-signout-btn")?.addEventListener("click", () => signOut(auth));
    return;
  }

  // Signed in with a non-admin Google account
  card.innerHTML = `
    <p class="eyebrow">Access Restricted</p>
    <h1 id="admin-heading" class="page-title">Store Admin Only</h1>
    <p class="page-subtitle">
      You are signed in as <strong>${esc(state.firebaseUser.email)}</strong>, which is not the registered Single Admin account for Wila &amp; Sniff.
    </p>
    <button type="button" class="btn btn-secondary btn-block" id="gate-signout-btn" style="margin-top:1.25rem;">Sign Out &amp; Switch Account</button>
  `;
  card.querySelector("#gate-signout-btn")?.addEventListener("click", () => signOut(auth));
}

function renderAdminOrdersTable() {
  const tbody = document.getElementById("admin-orders-tbody");
  const q = state.adminOrderSearch.trim().toLowerCase();
  const statusFilter = state.adminOrderStatus;

  const filtered = state.adminOrders.filter((o) => {
    if (statusFilter !== "All" && o.status !== statusFilter) return false;
    if (!q) return true;
    return [
      o.orderCode,
      o.id,
      o.customer?.name,
      o.customer?.address,
      o.customer?.contact,
      o.paymentMethodName,
      ...(o.items || []).map((i) => `${i.brand} ${i.name}`),
    ]
      .join(" ")
      .toLowerCase()
      .includes(q);
  });

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; padding:2rem; color:var(--ink-muted);">No matching orders found.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered
    .map(
      (o) => `
      <tr>
        <th scope="row">
          <div>${esc(o.orderCode || o.id)}</div>
          <div class="muted-text" style="font-size:0.75rem; font-weight:400;">${esc(formatDate(o.createdAt))}</div>
        </th>
        <td>
          <strong>${esc(o.customer?.name)}</strong><br>
          <span class="muted-text" style="font-size:0.78rem;">${esc(o.customer?.contact)}</span><br>
          <span class="muted-text" style="font-size:0.76rem;">${esc(o.customer?.address)}</span>
        </td>
        <td>${(o.items || []).map((i) => `<div>${i.qty}× ${esc(i.brand)} ${esc(i.name)}</div>`).join("")}</td>
        <td>${esc(o.paymentMethodName)}</td>
        <td><strong>${php(o.total)}</strong></td>
        <td>
          <label class="visually-hidden" for="status-${esc(o.id)}">Update status for ${esc(o.id)}</label>
          <select id="status-${esc(o.id)}" class="status-select" data-order-status="${esc(o.id)}">
            ${ORDER_STATUSES.map(
              (st) => `<option value="${esc(st)}" ${o.status === st ? "selected" : ""}>${esc(st)}</option>`
            ).join("")}
          </select>
        </td>
      </tr>
    `
    )
    .join("");
}

function renderAdminInventoryTable() {
  const tbody = document.getElementById("admin-inventory-tbody");
  const q = state.adminInventorySearch.trim().toLowerCase();
  const filtered = state.adminProducts.filter((p) =>
    !q ? true : `${p.brand} ${p.name} ${p.category} ${p.format}`.toLowerCase().includes(q)
  );

  tbody.innerHTML = filtered
    .map(
      (p) => `
      <tr>
        <th scope="row">
          <div class="inv-prod-cell">
            <img src="${esc(p.image)}" alt="${esc(p.name)}">
            <div>
              <div>${esc(p.brand)} ${esc(p.name)}</div>
              <div class="muted-text" style="font-size:0.76rem; font-weight:400;">${esc(p.size)}</div>
            </div>
          </div>
        </th>
        <td>${esc(p.category)} • ${esc(p.format)}</td>
        <td><strong>${php(p.price)}</strong></td>
        <td>
          <div class="stepper">
            <button type="button" data-stock-dec="${esc(p.id)}" aria-label="Decrease stock">−</button>
            <span style="color:${p.stock <= 3 ? "var(--danger)" : "var(--ink)"};">${p.stock}</span>
            <button type="button" data-stock-inc="${esc(p.id)}" aria-label="Increase stock">+</button>
          </div>
        </td>
        <td>
          <button type="button" class="btn btn-sm ${p.active ? "btn-secondary" : "btn-outline"}" data-toggle-active="${esc(p.id)}">
            ${p.active ? "Visible" : "Hidden"}
          </button>
        </td>
        <td>
          <button type="button" class="btn btn-sm btn-outline" data-edit-product="${esc(p.id)}">Edit</button>
        </td>
      </tr>
    `
    )
    .join("");
}

function renderAdminPayments() {
  const grid = document.getElementById("admin-payments-grid");
  grid.innerHTML = state.adminPayments
    .map(
      (pm) => `
      <article class="payment-admin-card ${pm.enabled ? "" : "is-disabled"}">
        <div class="payment-admin-head">
          <div>
            <strong style="font-size:1rem; color:var(--mauve-900);">${esc(pm.name)}</strong>
            <div class="muted-text" style="font-size:0.8rem;">${esc(pm.subtitle)}</div>
          </div>
          <label class="toggle-switch">
            <input type="checkbox" data-toggle-payment="${esc(pm.id)}" ${pm.enabled ? "checked" : ""}>
            <span>${pm.enabled ? "Active" : "Off"}</span>
          </label>
        </div>
        <div class="payment-instructions">${esc(pm.instructions)}</div>
        <div style="margin-top:auto; padding-top:0.4rem;">
          <button type="button" class="btn btn-sm btn-outline" data-edit-payment="${esc(pm.id)}">Edit Details</button>
        </div>
      </article>
    `
    )
    .join("");
}

function openProductEditor(productId = null) {
  const form = document.getElementById("admin-product-form");
  form.reset();
  const title = document.getElementById("admin-product-dialog-title");
  if (productId) {
    const p = state.adminProducts.find((x) => x.id === productId);
    if (!p) return;
    title.textContent = `Edit ${p.brand} ${p.name}`;
    document.getElementById("prod-id").value = p.id;
    document.getElementById("prod-brand").value = p.brand;
    document.getElementById("prod-name").value = p.name;
    document.getElementById("prod-size").value = p.size;
    document.getElementById("prod-category").value = p.category;
    document.getElementById("prod-format").value = p.format;
    document.getElementById("prod-price").value = p.price;
    document.getElementById("prod-stock").value = p.stock;
    document.getElementById("prod-image").value = p.image;
    document.getElementById("prod-notes").value = (p.notes || []).join(", ");
    document.getElementById("prod-description").value = p.description || "";
  } else {
    title.textContent = "Add New Perfume";
    document.getElementById("prod-id").value = "";
  }
  document.getElementById("admin-product-dialog").showModal();
}

function openPaymentEditor(paymentId = null) {
  const form = document.getElementById("admin-payment-form");
  form.reset();
  const title = document.getElementById("admin-payment-dialog-title");
  if (paymentId) {
    const pm = state.adminPayments.find((x) => x.id === paymentId);
    if (!pm) return;
    title.textContent = `Edit ${pm.name}`;
    document.getElementById("pay-id").value = pm.id;
    document.getElementById("pay-name").value = pm.name;
    document.getElementById("pay-subtitle").value = pm.subtitle;
    document.getElementById("pay-instructions").value = pm.instructions;
  } else {
    title.textContent = "Add Payment Option";
    document.getElementById("pay-id").value = "";
  }
  document.getElementById("admin-payment-dialog").showModal();
}

function renderAll() {
  renderHeaderAndSavedBanner();
  if (state.view === "shop") renderCatalog();
  if (state.view === "orders") renderClientOrders();
  if (state.view === "admin") renderAdmin();
  if (document.getElementById("cart-dialog")?.open) renderCartDialog();
}

// ============================================================================
// Event Wiring
// ============================================================================
function wireEvents() {
  document.addEventListener("click", async (e) => {
    const viewBtn = e.target.closest("[data-view]");
    if (viewBtn) {
      e.preventDefault();
      setView(viewBtn.getAttribute("data-view"));
      return;
    }

    const jumpFilter = e.target.closest("[data-jump-filter]");
    if (jumpFilter) {
      const f = jumpFilter.getAttribute("data-jump-filter");
      state.filter = f;
      for (const chip of document.querySelectorAll(".filter-chip")) {
        chip.classList.toggle("is-active", chip.getAttribute("data-filter") === f);
      }
      renderCatalog();
      document.getElementById("catalog").scrollIntoView({ behavior: "smooth" });
      return;
    }

    const openProd = e.target.closest("[data-open-product]");
    if (openProd) {
      openProductDialog(openProd.getAttribute("data-open-product"));
      return;
    }

    const addBtn = e.target.closest("[data-add-cart]");
    if (addBtn) {
      const res = addToCart(addBtn.getAttribute("data-add-cart"), 1);
      showToast(res.message);
      return;
    }

    const incBtn = e.target.closest("[data-cart-inc]");
    if (incBtn) return updateCartQty(incBtn.getAttribute("data-cart-inc"), 1);

    const decBtn = e.target.closest("[data-cart-dec]");
    if (decBtn) return updateCartQty(decBtn.getAttribute("data-cart-dec"), -1);

    const remBtn = e.target.closest("[data-cart-remove]");
    if (remBtn) return removeFromCart(remBtn.getAttribute("data-cart-remove"));

    const reorderBtn = e.target.closest("[data-reorder]");
    if (reorderBtn) {
      const order = state.clientOrders.find((o) => o.id === reorderBtn.getAttribute("data-reorder"));
      if (!order) return;
      let added = 0;
      for (const item of order.items || []) {
        const res = addToCart(item.productId, item.qty);
        if (res.ok) added += item.qty;
      }
      if (added > 0) {
        showToast(`Added ${added} item(s) to your bag for re-order.`);
        openCheckoutDialog();
      } else {
        showToast("Items from this order are currently out of stock.");
      }
      return;
    }

    // Admin actions
    const adminTab = e.target.closest("[data-admin-tab]");
    if (adminTab) return setAdminTab(adminTab.getAttribute("data-admin-tab"));

    const jumpAdmin = e.target.closest("[data-jump-admin]");
    if (jumpAdmin) return setAdminTab(jumpAdmin.getAttribute("data-jump-admin"));

    const restockBtn = e.target.closest("[data-restock]");
    if (restockBtn) {
      const id = restockBtn.getAttribute("data-restock");
      try {
        await apiFetch(`/api/admin/products/${encodeURIComponent(id)}`, {
          method: "PATCH",
          auth: true,
          body: JSON.stringify({ stockDelta: 5 }),
        });
        showToast("Added +5 bottles to inventory.");
        await Promise.all([syncAdminSession(), loadStorefront()]);
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    const stockInc = e.target.closest("[data-stock-inc]");
    if (stockInc) {
      const id = stockInc.getAttribute("data-stock-inc");
      try {
        await apiFetch(`/api/admin/products/${encodeURIComponent(id)}`, {
          method: "PATCH",
          auth: true,
          body: JSON.stringify({ stockDelta: 1 }),
        });
        await Promise.all([syncAdminSession(), loadStorefront()]);
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    const stockDec = e.target.closest("[data-stock-dec]");
    if (stockDec) {
      const id = stockDec.getAttribute("data-stock-dec");
      try {
        await apiFetch(`/api/admin/products/${encodeURIComponent(id)}`, {
          method: "PATCH",
          auth: true,
          body: JSON.stringify({ stockDelta: -1 }),
        });
        await Promise.all([syncAdminSession(), loadStorefront()]);
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    const toggleActive = e.target.closest("[data-toggle-active]");
    if (toggleActive) {
      const id = toggleActive.getAttribute("data-toggle-active");
      const prod = state.adminProducts.find((p) => p.id === id);
      if (!prod) return;
      try {
        await apiFetch(`/api/admin/products/${encodeURIComponent(id)}`, {
          method: "PATCH",
          auth: true,
          body: JSON.stringify({ active: !prod.active }),
        });
        await Promise.all([syncAdminSession(), loadStorefront()]);
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    const editProd = e.target.closest("[data-edit-product]");
    if (editProd) return openProductEditor(editProd.getAttribute("data-edit-product"));

    const editPay = e.target.closest("[data-edit-payment]");
    if (editPay) return openPaymentEditor(editPay.getAttribute("data-edit-payment"));
  });

  document.getElementById("brand-home-link").addEventListener("click", (e) => {
    e.preventDefault();
    setView("shop");
  });

  document.getElementById("open-cart-btn").addEventListener("click", openCartDialog);
  document.getElementById("mob-nav-bag").addEventListener("click", openCartDialog);

  // Notification Center
  document.getElementById("open-notifs-btn").addEventListener("click", () => {
    renderNotificationsDialog();
    document.getElementById("notifications-dialog").showModal();
  });

  document.getElementById("mark-notifs-read-btn").addEventListener("click", async () => {
    try {
      if (state.isAdmin) {
        await apiFetch("/api/admin/notifications/read", { method: "POST", auth: true });
      }
      await apiFetch("/api/notifications/customer/read", {
        method: "POST",
        body: JSON.stringify({ clientToken: state.clientToken }),
      });
      state.clientNotifications.forEach((n) => (n.read = true));
      state.adminNotifications.forEach((n) => (n.read = true));
      renderHeaderAndSavedBanner();
      renderNotificationsDialog();
      showToast("All notifications marked as read.");
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById("hero-policy-btn").addEventListener("click", () => {
    document.getElementById("policy-dialog").showModal();
  });

  document.getElementById("banner-view-orders").addEventListener("click", () => setView("orders"));
  document.getElementById("banner-clear-profile").addEventListener("click", () => {
    saveCustomerProfile(null);
    showToast("Saved customer info cleared.");
    renderAll();
  });

  document.getElementById("checkout-clear-saved").addEventListener("click", () => {
    saveCustomerProfile(null);
    document.getElementById("checkout-form").reset();
    document.getElementById("checkout-saved-notice").hidden = true;
    renderCheckoutPaymentOptions();
  });

  document.getElementById("category-filters").addEventListener("click", (e) => {
    const chip = e.target.closest(".filter-chip");
    if (!chip) return;
    state.filter = chip.getAttribute("data-filter");
    for (const c of document.querySelectorAll(".filter-chip")) {
      c.classList.toggle("is-active", c === chip);
    }
    renderCatalog();
  });

  document.getElementById("catalog-search").addEventListener("input", (e) => {
    state.search = e.target.value;
    renderCatalog();
  });

  document.getElementById("catalog-sort").addEventListener("change", (e) => {
    state.sort = e.target.value;
    renderCatalog();
  });

  // Guest Checkout Submit -> Live Firestore Transaction
  document.getElementById("checkout-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    if (!form.reportValidity()) return;

    const selectedPay = form.querySelector('input[name="paymentMethodId"]:checked');
    const payErr = document.getElementById("checkout-payment-error");
    if (!selectedPay) {
      payErr.hidden = false;
      return;
    }
    payErr.hidden = true;

    const submitBtn = document.getElementById("place-order-submit");
    submitBtn.disabled = true;
    submitBtn.textContent = "Placing Order...";

    try {
      const name = document.getElementById("checkout-name").value.trim();
      const address = document.getElementById("checkout-address").value.trim();
      const contact = document.getElementById("checkout-contact").value.trim();
      const saveDetails = document.getElementById("checkout-save-details").checked;

      const { order } = await apiFetch("/api/orders", {
        method: "POST",
        body: JSON.stringify({
          clientToken: state.clientToken,
          customer: { name, address, contact },
          paymentMethodId: selectedPay.value,
          items: state.cart,
        }),
      });

      if (saveDetails) {
        saveCustomerProfile({ name, address, contact, paymentMethodId: selectedPay.value });
      }
      state.cart = [];
      saveCart();

      document.getElementById("checkout-dialog").close();
      showOrderSuccessDialog(order);
      await Promise.all([loadStorefront(), loadCustomerOrdersAndNotifs(false)]);
    } catch (err) {
      showToast(err.message);
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = "Confirm & Place Order";
    }
  });

  document.getElementById("success-view-orders-btn").addEventListener("click", () => {
    document.getElementById("order-success-dialog").close();
    setView("orders");
  });

  // Admin Logout & Notification Email Save
  document.getElementById("admin-logout-btn").addEventListener("click", async () => {
    await signOut(auth);
    showToast("Signed out of Admin Panel.");
  });

  document.getElementById("admin-notif-email-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = document.getElementById("admin-notif-email-input").value.trim();
    try {
      await apiFetch("/api/admin/settings", {
        method: "PATCH",
        auth: true,
        body: JSON.stringify({ notificationEmail: email }),
      });
      if (state.adminSettings) state.adminSettings.notificationEmail = email;
      showToast(`Notification email updated to ${email}.`);
      renderAdmin();
    } catch (err) {
      showToast(err.message);
    }
  });

  // Admin Orders Search & Status
  document.getElementById("admin-order-search").addEventListener("input", (e) => {
    state.adminOrderSearch = e.target.value;
    renderAdminOrdersTable();
  });

  document.getElementById("admin-order-status-filter").addEventListener("change", (e) => {
    state.adminOrderStatus = e.target.value;
    renderAdminOrdersTable();
  });

  document.getElementById("admin-orders-tbody").addEventListener("change", async (e) => {
    const sel = e.target.closest("[data-order-status]");
    if (!sel) return;
    const orderId = sel.getAttribute("data-order-status");
    try {
      await apiFetch(`/api/admin/orders/${encodeURIComponent(orderId)}/status`, {
        method: "PATCH",
        auth: true,
        body: JSON.stringify({ status: sel.value }),
      });
      showToast(`Order ${orderId} updated to ${sel.value}. Customer notified.`);
      await Promise.all([loadStorefront(), loadCustomerOrdersAndNotifs(false)]);
    } catch (err) {
      showToast(err.message);
    }
  });

  // Admin Inventory Search & Product Form
  document.getElementById("admin-inventory-search").addEventListener("input", (e) => {
    state.adminInventorySearch = e.target.value;
    renderAdminInventoryTable();
  });

  document.getElementById("admin-add-product-btn").addEventListener("click", () => openProductEditor(null));

  document.getElementById("admin-product-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    if (!form.reportValidity()) return;

    try {
      await apiFetch("/api/admin/products", {
        method: "POST",
        auth: true,
        body: JSON.stringify({
          id: document.getElementById("prod-id").value || undefined,
          brand: document.getElementById("prod-brand").value.trim(),
          name: document.getElementById("prod-name").value.trim(),
          size: document.getElementById("prod-size").value.trim(),
          category: document.getElementById("prod-category").value,
          format: document.getElementById("prod-format").value,
          price: Number(document.getElementById("prod-price").value),
          stock: Number(document.getElementById("prod-stock").value),
          image: document.getElementById("prod-image").value,
          notes: document.getElementById("prod-notes").value,
          description: document.getElementById("prod-description").value.trim(),
        }),
      });
      document.getElementById("admin-product-dialog").close();
      showToast("Perfume saved to Wila & Sniff. catalog.");
      await Promise.all([syncAdminSession(), loadStorefront()]);
    } catch (err) {
      showToast(err.message);
    }
  });

  // Admin Payments Toggle & Form
  document.getElementById("admin-payments-grid").addEventListener("change", async (e) => {
    const toggle = e.target.closest("[data-toggle-payment]");
    if (!toggle) return;
    const id = toggle.getAttribute("data-toggle-payment");
    try {
      await apiFetch(`/api/admin/payments/${encodeURIComponent(id)}`, {
        method: "PATCH",
        auth: true,
        body: JSON.stringify({ enabled: toggle.checked }),
      });
      showToast("Checkout payment options updated.");
      await Promise.all([syncAdminSession(), loadStorefront()]);
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById("admin-add-payment-btn").addEventListener("click", () => openPaymentEditor(null));

  document.getElementById("admin-payment-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    if (!form.reportValidity()) return;

    try {
      await apiFetch("/api/admin/payments", {
        method: "POST",
        auth: true,
        body: JSON.stringify({
          id: document.getElementById("pay-id").value || undefined,
          name: document.getElementById("pay-name").value,
          subtitle: document.getElementById("pay-subtitle").value,
          instructions: document.getElementById("pay-instructions").value,
        }),
      });
      document.getElementById("admin-payment-dialog").close();
      showToast("Payment option saved.");
      await Promise.all([syncAdminSession(), loadStorefront()]);
    } catch (err) {
      showToast(err.message);
    }
  });
}

// ============================================================================
// PWA Service Worker & 1-Tap Android/Desktop Install Prompt
// ============================================================================
function initPwaInstall() {
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("/sw.js").catch((err) => {
        console.warn("Service worker registration skipped:", err?.message || err);
      });
    });
  }

  const installBtn = document.getElementById("install-app-btn");
  if (!installBtn) return;

  const isStandalone =
    window.matchMedia("(display-mode: standalone)").matches ||
    window.navigator.standalone === true;
  if (isStandalone) return;

  let deferredPrompt = null;
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
  if (isIos) {
    installBtn.hidden = false;
  }

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredPrompt = e;
    installBtn.hidden = false;
  });

  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    installBtn.hidden = true;
    showToast("Wila & Sniff. app installed on your device!");
  });

  installBtn.addEventListener("click", async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      const { outcome } = await deferredPrompt.userChoice;
      if (outcome === "accepted") {
        installBtn.hidden = true;
      }
      deferredPrompt = null;
    } else if (isIos) {
      showToast('To install on iPhone/iPad: tap Share (↑) then "Add to Home Screen".');
    } else {
      showToast('Open browser menu (⋮) and tap "Install app" or "Add to Home screen".');
    }
  });
}

// ============================================================================
// Bootstrap
// ============================================================================
initPwaInstall();
initDialogFallbacks();
initFormAriaSync();
wireEvents();

onAuthStateChanged(auth, (user) => {
  state.firebaseUser = user || null;
  syncAdminSession();
});

loadStorefront();
loadCustomerOrdersAndNotifs(false);

customerPollTimer = setInterval(() => {
  loadCustomerOrdersAndNotifs(true);
}, 12000);

window.addEventListener("focus", () => {
  loadCustomerOrdersAndNotifs(true);
});
