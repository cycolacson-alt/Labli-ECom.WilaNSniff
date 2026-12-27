import { ORDER_STATUSES, FREE_SHIPPING_THRESHOLD } from "./data.js";
import { store } from "./store.js";

// ============================================================================
// Helpers
// ============================================================================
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
    return iso;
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
  setTimeout(() => el.remove(), 3200);
}

// ============================================================================
// UI State
// ============================================================================
const ui = {
  view: "shop", // shop | orders | studio | admin
  adminTab: "dashboard", // dashboard | orders | inventory | payments
  filter: "All",
  search: "",
  sort: "featured",
  adminOrderSearch: "",
  adminOrderStatus: "All",
  adminInventorySearch: "",
};

// ============================================================================
// Modern Web Guidance: Dialog light-dismiss fallback & ARIA validation sync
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
    if (supportsUserInvalid) {
      invalid = el.matches(":user-invalid");
    } else {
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
// Navigation & View Switching
// ============================================================================
function setView(viewName) {
  ui.view = viewName;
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
  ui.adminTab = tabName;
  for (const btn of document.querySelectorAll("[data-admin-tab]")) {
    btn.classList.toggle("is-active", btn.getAttribute("data-admin-tab") === tabName);
  }
  for (const panel of document.querySelectorAll(".admin-panel")) {
    const active = panel.id === `admin-panel-${tabName}`;
    panel.hidden = !active;
    panel.classList.toggle("is-active", active);
  }
}

// ============================================================================
// Renderers: Header, Badges & Storefront
// ============================================================================
function renderHeaderAndSavedBanner() {
  const cart = store.getCartDetails();
  document.getElementById("header-cart-count").textContent = cart.count;
  document.getElementById("mob-cart-count").textContent = cart.count;

  const clientOrders = store.state.orders.filter((o) => o.isClientOrder);
  document.getElementById("desktop-orders-count").textContent = clientOrders.length;

  const bannerWrap = document.getElementById("saved-profile-banner-wrap");
  const saved = store.state.savedCustomer;
  if (saved && saved.name) {
    bannerWrap.hidden = false;
    document.getElementById("saved-profile-name").textContent = saved.name;
  } else {
    bannerWrap.hidden = true;
  }
}

function getFilteredProducts() {
  let list = store.state.products.filter((p) => p.active);

  if (ui.filter !== "All") {
    list = list.filter((p) => {
      if (ui.filter === "On-Hand") return p.format === "On-Hand";
      if (ui.filter === "Pre-Order") return p.format === "Pre-Order";
      if (ui.filter === "Decants") return p.format === "Decant" || p.category === "Decants";
      return p.category === ui.filter;
    });
  }

  const q = ui.search.trim().toLowerCase();
  if (q) {
    list = list.filter((p) => {
      const hay = [
        p.brand,
        p.name,
        p.category,
        p.format,
        p.size,
        ...(p.notes || []),
        ...(p.accords || []).map((a) => a.label),
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }

  if (ui.sort === "price-asc") list.sort((a, b) => a.price - b.price);
  else if (ui.sort === "price-desc") list.sort((a, b) => b.price - a.price);
  else if (ui.sort === "stock-desc") list.sort((a, b) => b.stock - a.stock);
  else list.sort((a, b) => Number(b.featured) - Number(a.featured));

  return list;
}

function renderCatalog() {
  const grid = document.getElementById("product-grid");
  const label = document.getElementById("catalog-count-label");
  const products = getFilteredProducts();

  label.textContent = `Showing ${products.length} authentic fragrance${products.length === 1 ? "" : "s"}`;

  if (products.length === 0) {
    grid.innerHTML = `
      <div class="empty-state" style="grid-column: 1 / -1;">
        <h3>No matching fragrances found</h3>
        <p>Try clearing your search or selecting another category filter.</p>
      </div>
    `;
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

// ============================================================================
// Product Detail Modal
// ============================================================================
function openProductDialog(productId) {
  const p = store.state.products.find((x) => x.id === productId);
  if (!p) return;

  document.getElementById("product-dialog-title").textContent = `${p.brand} — ${p.name}`;
  const body = document.getElementById("product-dialog-body");

  const accordsHtml = (p.accords || [])
    .map(
      (a) =>
        `<div class="accord-bar" style="width:${Math.max(40, a.pct)}%; background:${esc(a.color)};">${esc(a.label)}</div>`
    )
    .join("");

  const notesHtml = (p.notes || [])
    .map((n) => `<span class="accord-pill">${esc(n)}</span>`)
    .join("");

  body.innerHTML = `
    <div class="pd-grid">
      <div>
        <img src="${esc(p.image)}" alt="${esc(p.brand)} ${esc(p.name)}" class="pd-image">
      </div>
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

        <div class="accords-block">
          <h2>Main Accords</h2>
          ${accordsHtml}
        </div>

        <div class="accords-block">
          <h2>Key Fragrance Notes</h2>
          <div class="accord-chips">${notesHtml}</div>
        </div>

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
    const res = store.addToCart(p.id, 1);
    showToast(res.message);
    if (res.ok) {
      document.getElementById("product-dialog").close();
    }
  });

  document.getElementById("product-dialog").showModal();
}

// ============================================================================
// Shopping Bag & Guest Checkout Modals
// ============================================================================
function openCartDialog() {
  renderCartDialog();
  document.getElementById("cart-dialog").showModal();
}

function renderCartDialog() {
  const cart = store.getCartDetails();
  const body = document.getElementById("cart-dialog-body");
  const foot = document.getElementById("cart-dialog-foot");

  if (cart.items.length === 0) {
    body.innerHTML = `
      <div class="empty-state">
        <h3>Your shopping bag is empty</h3>
        <p>Browse our authentic niche, designer, Middle Eastern perfumes and 10ml decants to get started.</p>
      </div>
    `;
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
  const cart = store.getCartDetails();
  if (cart.items.length === 0) {
    showToast("Add at least one scent to your bag first.");
    return;
  }

  // Summary box
  const summary = document.getElementById("checkout-order-summary");
  summary.innerHTML = `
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

  // Populate saved details if present
  const saved = store.state.savedCustomer;
  const savedNotice = document.getElementById("checkout-saved-notice");
  const nameEl = document.getElementById("checkout-name");
  const addrEl = document.getElementById("checkout-address");
  const contactEl = document.getElementById("checkout-contact");

  if (saved) {
    savedNotice.hidden = false;
    nameEl.value = saved.name || "";
    addrEl.value = saved.address || "";
    contactEl.value = saved.contact || "";
  } else {
    savedNotice.hidden = true;
  }

  // Render active Admin payment options
  renderCheckoutPaymentOptions(saved?.paymentMethodId);

  document.getElementById("checkout-dialog").showModal();
}

function renderCheckoutPaymentOptions(preferredId) {
  const container = document.getElementById("checkout-payment-options");
  const activePayments = store.state.paymentOptions.filter((pm) => pm.enabled);

  if (activePayments.length === 0) {
    container.innerHTML = `<p class="muted-text">No payment options are currently enabled by the store admin.</p>`;
    return;
  }

  const defaultId =
    activePayments.find((p) => p.id === preferredId)?.id || activePayments[0].id;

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
  const body = document.getElementById("order-success-body");
  body.innerHTML = `
    <p style="margin-top:0;">Thank you, <strong>${esc(order.customer.name)}</strong>! Your order has been recorded in both your <strong>My Orders</strong> history and the <strong>Wila &amp; Sniff. Admin Panel</strong>.</p>
    <div class="checkout-summary-box">
      <div><strong>Order ID:</strong> ${esc(order.id)}</div>
      <div><strong>Payment Option:</strong> ${esc(order.paymentMethodName)}</div>
      <div><strong>Delivery Address:</strong> ${esc(order.customer.address)}</div>
      <div><strong>Contact:</strong> ${esc(order.customer.contact)}</div>
      <div style="margin-top:0.45rem; font-size:1rem;"><strong>Total: ${php(order.total)}</strong></div>
    </div>
    <p class="muted-text" style="margin-bottom:0;">You can track status updates or re-order anytime from the <strong>My Orders</strong> tab.</p>
  `;
  document.getElementById("order-success-dialog").showModal();
}

// ============================================================================
// Renderers: Client Purchase History
// ============================================================================
function renderClientOrders() {
  const savedContainer = document.getElementById("saved-customer-card-container");
  const saved = store.state.savedCustomer;

  if (saved) {
    savedContainer.innerHTML = `
      <div class="saved-profile-banner" style="margin-top:0; margin-bottom:1.25rem;">
        <div>
          <strong>Saved Re-Order Profile:</strong> ${esc(saved.name)} • ${esc(saved.contact)}<br>
          <span class="muted-text">${esc(saved.address)}</span>
        </div>
        <button type="button" class="btn btn-sm btn-outline" id="orders-clear-saved">Forget Saved Info</button>
      </div>
    `;
    savedContainer.querySelector("#orders-clear-saved")?.addEventListener("click", () => {
      store.clearSavedCustomer();
      showToast("Saved customer details cleared.");
    });
  } else {
    savedContainer.innerHTML = "";
  }

  const list = document.getElementById("client-orders-list");
  const orders = store.state.orders.filter((o) => o.isClientOrder);

  if (orders.length === 0) {
    list.innerHTML = `
      <div class="empty-state">
        <h3>No orders recorded yet</h3>
        <p>Place an order via Guest Checkout and your purchase history will appear here.</p>
      </div>
    `;
    return;
  }

  list.innerHTML = orders
    .map(
      (o) => `
      <article class="order-card">
        <div class="order-card-head">
          <div>
            <span class="order-id">${esc(o.id)}</span>
            <span class="order-date">${esc(formatDate(o.createdAt))}</span>
          </div>
          <span class="status-badge ${statusClass(o.status)}">${esc(o.status)}</span>
        </div>
        <div class="order-items-mini">
          ${o.items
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
            <strong>${esc(o.customer.name)}</strong> (${esc(o.customer.contact)})<br>
            ${esc(o.customer.address)} • Paid via <strong>${esc(o.paymentMethodName)}</strong>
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
// Renderers: Single Admin Panel
// ============================================================================
function renderAdmin() {
  const gate = document.getElementById("admin-login-gate");
  const workspace = document.getElementById("admin-workspace");

  if (!store.state.adminLoggedIn) {
    gate.hidden = false;
    workspace.hidden = true;
    return;
  }

  gate.hidden = true;
  workspace.hidden = false;

  const orders = store.state.orders;
  const products = store.state.products;
  const validOrders = orders.filter((o) => o.status !== "Cancelled");
  const totalRevenue = validOrders.reduce((s, o) => s + o.total, 0);
  const pendingCount = orders.filter((o) => o.status === "Pending").length;
  const lowStockItems = products.filter((p) => p.stock <= 3);
  const totalUnits = products.reduce((s, p) => s + p.stock, 0);

  document.getElementById("admin-pending-badge").textContent = pendingCount;

  // KPIs
  document.getElementById("admin-kpi-grid").innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">Total Sales (Active)</div>
      <div class="kpi-value">${php(totalRevenue)}</div>
      <div class="kpi-sub">${validOrders.length} non-cancelled order(s)</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Pending Orders</div>
      <div class="kpi-value">${pendingCount}</div>
      <div class="kpi-sub">Needs owner confirmation</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Total Bottles / Stock</div>
      <div class="kpi-value">${totalUnits}</div>
      <div class="kpi-sub">Across ${products.length} listed fragrances</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Low Stock Alerts</div>
      <div class="kpi-value" style="color:${lowStockItems.length ? "var(--danger)" : "var(--success)"};">${lowStockItems.length}</div>
      <div class="kpi-sub">Items with 3 or fewer units</div>
    </div>
  `;

  // Low stock alerts
  const lowStockEl = document.getElementById("admin-low-stock-list");
  if (lowStockItems.length === 0) {
    lowStockEl.innerHTML = `<p class="muted-text">All perfumes are comfortably stocked.</p>`;
  } else {
    lowStockEl.innerHTML = lowStockItems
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
  }

  // Recent orders
  document.getElementById("admin-recent-orders-list").innerHTML = orders
    .slice(0, 5)
    .map(
      (o) => `
      <div class="alert-row">
        <div>
          <strong>${esc(o.id)}</strong> — ${esc(o.customer.name)}
          <div class="muted-text">${o.items.length} item(s) • ${esc(o.paymentMethodName)} • ${php(o.total)}</div>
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

function renderAdminOrdersTable() {
  const tbody = document.getElementById("admin-orders-tbody");
  const q = ui.adminOrderSearch.trim().toLowerCase();
  const statusFilter = ui.adminOrderStatus;

  const filtered = store.state.orders.filter((o) => {
    if (statusFilter !== "All" && o.status !== statusFilter) return false;
    if (!q) return true;
    const hay = [
      o.id,
      o.customer.name,
      o.customer.address,
      o.customer.contact,
      o.paymentMethodName,
      ...o.items.map((i) => `${i.brand} ${i.name}`),
    ]
      .join(" ")
      .toLowerCase();
    return hay.includes(q);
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
          <div>${esc(o.id)}</div>
          <div class="muted-text" style="font-size:0.75rem; font-weight:400;">${esc(formatDate(o.createdAt))}</div>
        </th>
        <td>
          <strong>${esc(o.customer.name)}</strong><br>
          <span class="muted-text" style="font-size:0.78rem;">${esc(o.customer.contact)}</span><br>
          <span class="muted-text" style="font-size:0.76rem;">${esc(o.customer.address)}</span>
        </td>
        <td>
          ${o.items
            .map((i) => `<div>${i.qty}× ${esc(i.brand)} ${esc(i.name)}</div>`)
            .join("")}
        </td>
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
  const q = ui.adminInventorySearch.trim().toLowerCase();

  const filtered = store.state.products.filter((p) => {
    if (!q) return true;
    return `${p.brand} ${p.name} ${p.category} ${p.format}`.toLowerCase().includes(q);
  });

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
  grid.innerHTML = store.state.paymentOptions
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

// ============================================================================
// Admin Editor Dialogs
// ============================================================================
function openProductEditor(productId = null) {
  const form = document.getElementById("admin-product-form");
  form.reset();
  const title = document.getElementById("admin-product-dialog-title");

  if (productId) {
    const p = store.state.products.find((x) => x.id === productId);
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
    const pm = store.state.paymentOptions.find((x) => x.id === paymentId);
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

// ============================================================================
// Master Render & Event Wiring
// ============================================================================
function renderAll() {
  renderHeaderAndSavedBanner();
  if (ui.view === "shop") renderCatalog();
  if (ui.view === "orders") renderClientOrders();
  if (ui.view === "admin") renderAdmin();
  if (document.getElementById("cart-dialog").open) renderCartDialog();
}

function wireEvents() {
  // Navigation
  document.addEventListener("click", (e) => {
    const viewBtn = e.target.closest("[data-view]");
    if (viewBtn) {
      e.preventDefault();
      setView(viewBtn.getAttribute("data-view"));
      return;
    }

    const jumpFilter = e.target.closest("[data-jump-filter]");
    if (jumpFilter) {
      const f = jumpFilter.getAttribute("data-jump-filter");
      ui.filter = f;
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
      const res = store.addToCart(addBtn.getAttribute("data-add-cart"), 1);
      showToast(res.message);
      return;
    }

    const incBtn = e.target.closest("[data-cart-inc]");
    if (incBtn) {
      store.updateCartQty(incBtn.getAttribute("data-cart-inc"), 1);
      return;
    }

    const decBtn = e.target.closest("[data-cart-dec]");
    if (decBtn) {
      store.updateCartQty(decBtn.getAttribute("data-cart-dec"), -1);
      return;
    }

    const remBtn = e.target.closest("[data-cart-remove]");
    if (remBtn) {
      store.removeFromCart(remBtn.getAttribute("data-cart-remove"));
      return;
    }

    const reorderBtn = e.target.closest("[data-reorder]");
    if (reorderBtn) {
      const res = store.reorderFromHistory(reorderBtn.getAttribute("data-reorder"));
      showToast(res.message);
      if (res.ok) openCheckoutDialog();
      return;
    }

    // Admin actions
    const adminTab = e.target.closest("[data-admin-tab]");
    if (adminTab) {
      setAdminTab(adminTab.getAttribute("data-admin-tab"));
      return;
    }

    const jumpAdmin = e.target.closest("[data-jump-admin]");
    if (jumpAdmin) {
      setAdminTab(jumpAdmin.getAttribute("data-jump-admin"));
      return;
    }

    const restockBtn = e.target.closest("[data-restock]");
    if (restockBtn) {
      store.adjustStock(restockBtn.getAttribute("data-restock"), 5);
      showToast("Added +5 bottles to inventory.");
      return;
    }

    const stockInc = e.target.closest("[data-stock-inc]");
    if (stockInc) {
      store.adjustStock(stockInc.getAttribute("data-stock-inc"), 1);
      return;
    }

    const stockDec = e.target.closest("[data-stock-dec]");
    if (stockDec) {
      store.adjustStock(stockDec.getAttribute("data-stock-dec"), -1);
      return;
    }

    const toggleActive = e.target.closest("[data-toggle-active]");
    if (toggleActive) {
      store.toggleProductActive(toggleActive.getAttribute("data-toggle-active"));
      return;
    }

    const editProd = e.target.closest("[data-edit-product]");
    if (editProd) {
      openProductEditor(editProd.getAttribute("data-edit-product"));
      return;
    }

    const editPay = e.target.closest("[data-edit-payment]");
    if (editPay) {
      openPaymentEditor(editPay.getAttribute("data-edit-payment"));
      return;
    }
  });

  // Brand Home
  document.getElementById("brand-home-link").addEventListener("click", (e) => {
    e.preventDefault();
    setView("shop");
  });

  // Bag triggers
  document.getElementById("open-cart-btn").addEventListener("click", openCartDialog);
  document.getElementById("mob-nav-bag").addEventListener("click", openCartDialog);

  // Policy modal trigger
  document.getElementById("hero-policy-btn").addEventListener("click", () => {
    document.getElementById("policy-dialog").showModal();
  });

  // Saved banner buttons
  document.getElementById("banner-view-orders").addEventListener("click", () => setView("orders"));
  document.getElementById("banner-clear-profile").addEventListener("click", () => {
    store.clearSavedCustomer();
    showToast("Saved customer info cleared.");
  });
  document.getElementById("checkout-clear-saved").addEventListener("click", () => {
    store.clearSavedCustomer();
    document.getElementById("checkout-form").reset();
    document.getElementById("checkout-saved-notice").hidden = true;
    renderCheckoutPaymentOptions();
  });

  // Catalog Filters, Search & Sort
  document.getElementById("category-filters").addEventListener("click", (e) => {
    const chip = e.target.closest(".filter-chip");
    if (!chip) return;
    ui.filter = chip.getAttribute("data-filter");
    for (const c of document.querySelectorAll(".filter-chip")) {
      c.classList.toggle("is-active", c === chip);
    }
    renderCatalog();
  });

  document.getElementById("catalog-search").addEventListener("input", (e) => {
    ui.search = e.target.value;
    renderCatalog();
  });

  document.getElementById("catalog-sort").addEventListener("change", (e) => {
    ui.sort = e.target.value;
    renderCatalog();
  });

  // Guest Checkout Submit
  document.getElementById("checkout-form").addEventListener("submit", (e) => {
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

    const res = store.placeOrder({
      name: document.getElementById("checkout-name").value,
      address: document.getElementById("checkout-address").value,
      contact: document.getElementById("checkout-contact").value,
      paymentMethodId: selectedPay.value,
      saveDetails: document.getElementById("checkout-save-details").checked,
    });

    if (!res.ok) {
      showToast(res.message);
      return;
    }

    document.getElementById("checkout-dialog").close();
    showOrderSuccessDialog(res.order);
  });

  document.getElementById("success-view-orders-btn").addEventListener("click", () => {
    document.getElementById("order-success-dialog").close();
    setView("orders");
  });

  // Admin Login
  document.getElementById("admin-login-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const email = document.getElementById("admin-email").value;
    const password = document.getElementById("admin-password").value;
    const errBox = document.getElementById("admin-login-error");

    if (store.loginAdmin(email, password)) {
      errBox.hidden = true;
      showToast("Signed in to Wila & Sniff. Admin Panel.");
    } else {
      errBox.textContent = "Invalid admin credentials. Use admin@wilaandsniff.ph / wila2026.";
      errBox.hidden = false;
    }
  });

  document.getElementById("admin-logout-btn").addEventListener("click", () => {
    store.logoutAdmin();
    showToast("Signed out of Admin Panel.");
  });

  document.getElementById("admin-reset-demo-btn").addEventListener("click", () => {
    store.resetDemo();
    showToast("Demo data restored to initial state.");
  });

  // Admin Orders Search & Status Changes
  document.getElementById("admin-order-search").addEventListener("input", (e) => {
    ui.adminOrderSearch = e.target.value;
    renderAdminOrdersTable();
  });

  document.getElementById("admin-order-status-filter").addEventListener("change", (e) => {
    ui.adminOrderStatus = e.target.value;
    renderAdminOrdersTable();
  });

  document.getElementById("admin-orders-tbody").addEventListener("change", (e) => {
    const sel = e.target.closest("[data-order-status]");
    if (!sel) return;
    const orderId = sel.getAttribute("data-order-status");
    store.updateOrderStatus(orderId, sel.value);
    showToast(`Order ${orderId} updated to ${sel.value}.`);
  });

  // Admin Inventory Search & Add Product
  document.getElementById("admin-inventory-search").addEventListener("input", (e) => {
    ui.adminInventorySearch = e.target.value;
    renderAdminInventoryTable();
  });

  document.getElementById("admin-add-product-btn").addEventListener("click", () => openProductEditor(null));

  document.getElementById("admin-product-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    if (!form.reportValidity()) return;

    store.saveProduct({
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
    });

    document.getElementById("admin-product-dialog").close();
    showToast("Perfume saved to Wila & Sniff. catalog.");
  });

  // Admin Payments Toggle & Form
  document.getElementById("admin-payments-grid").addEventListener("change", (e) => {
    const toggle = e.target.closest("[data-toggle-payment]");
    if (!toggle) return;
    store.togglePaymentOption(toggle.getAttribute("data-toggle-payment"));
    showToast("Checkout payment options updated.");
  });

  document.getElementById("admin-add-payment-btn").addEventListener("click", () => openPaymentEditor(null));

  document.getElementById("admin-payment-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    if (!form.reportValidity()) return;

    const id = document.getElementById("pay-id").value;
    const payload = {
      name: document.getElementById("pay-name").value,
      subtitle: document.getElementById("pay-subtitle").value,
      instructions: document.getElementById("pay-instructions").value,
    };

    if (id) store.updatePaymentOption(id, payload);
    else store.addPaymentOption(payload);

    document.getElementById("admin-payment-dialog").close();
    showToast("Payment option saved.");
  });
}

// ============================================================================
// Bootstrap
// ============================================================================
initDialogFallbacks();
initFormAriaSync();
wireEvents();
store.subscribe(renderAll);
renderAll();
