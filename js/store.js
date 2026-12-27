import {
  INITIAL_PRODUCTS,
  INITIAL_PAYMENT_OPTIONS,
  INITIAL_ORDERS,
  SHIPPING_FEE,
  FREE_SHIPPING_THRESHOLD,
} from "./data.js";

const STORAGE_KEY = "wila_sniff_ecom_state_v1";

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function defaultState() {
  return {
    products: deepClone(INITIAL_PRODUCTS),
    paymentOptions: deepClone(INITIAL_PAYMENT_OPTIONS),
    orders: deepClone(INITIAL_ORDERS),
    cart: [],
    savedCustomer: null, // { name, address, contact, paymentMethodId }
    adminLoggedIn: false,
  };
}

class Store {
  constructor() {
    this.state = this.load();
    this.listeners = new Set();
  }

  load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const parsed = JSON.parse(raw);
      return {
        ...defaultState(),
        ...parsed,
      };
    } catch {
      return defaultState();
    }
  }

  save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
    } catch {
      // Ignore storage quota errors in restricted modes
    }
    this.listeners.forEach((fn) => fn(this.state));
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  resetDemo() {
    const keepAdmin = this.state.adminLoggedIn;
    this.state = defaultState();
    this.state.adminLoggedIn = keepAdmin;
    this.save();
  }

  // --- Cart ---
  addToCart(productId, qty = 1) {
    const product = this.state.products.find((p) => p.id === productId);
    if (!product || !product.active || product.stock <= 0) {
      return { ok: false, message: "This scent is currently out of stock." };
    }
    const existing = this.state.cart.find((c) => c.productId === productId);
    const desiredQty = (existing ? existing.qty : 0) + qty;
    if (desiredQty > product.stock) {
      return {
        ok: false,
        message: `Only ${product.stock} left in stock for ${product.name}.`,
      };
    }
    if (existing) {
      existing.qty = desiredQty;
    } else {
      this.state.cart.push({ productId, qty });
    }
    this.save();
    return { ok: true, message: `Added ${product.name} to your bag.` };
  }

  updateCartQty(productId, delta) {
    const item = this.state.cart.find((c) => c.productId === productId);
    const product = this.state.products.find((p) => p.id === productId);
    if (!item || !product) return;
    const nextQty = item.qty + delta;
    if (nextQty <= 0) {
      this.state.cart = this.state.cart.filter((c) => c.productId !== productId);
    } else if (nextQty <= product.stock) {
      item.qty = nextQty;
    }
    this.save();
  }

  removeFromCart(productId) {
    this.state.cart = this.state.cart.filter((c) => c.productId !== productId);
    this.save();
  }

  clearCart() {
    this.state.cart = [];
    this.save();
  }

  getCartDetails() {
    const items = [];
    let subtotal = 0;
    let hasPreOrder = false;

    for (const c of this.state.cart) {
      const p = this.state.products.find((prod) => prod.id === c.productId);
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

  // --- Guest Checkout & Saved Customer ---
  saveCustomerProfile(profile) {
    this.state.savedCustomer = profile;
    this.save();
  }

  clearSavedCustomer() {
    this.state.savedCustomer = null;
    this.save();
  }

  placeOrder({ name, address, contact, paymentMethodId, saveDetails }) {
    const cart = this.getCartDetails();
    if (cart.items.length === 0) {
      return { ok: false, message: "Your bag is empty." };
    }

    const payment = this.state.paymentOptions.find(
      (pm) => pm.id === paymentMethodId && pm.enabled
    );
    if (!payment) {
      return { ok: false, message: "Please select an active payment option." };
    }

    // Validate stock
    for (const item of cart.items) {
      const prod = this.state.products.find((p) => p.id === item.id);
      if (!prod || prod.stock < item.qty) {
        return {
          ok: false,
          message: `Insufficient stock for ${item.name} (${prod ? prod.stock : 0} available).`,
        };
      }
    }

    // Deduct stock
    for (const item of cart.items) {
      const prod = this.state.products.find((p) => p.id === item.id);
      prod.stock -= item.qty;
    }

    const orderNum = 1045 + this.state.orders.length;
    const order = {
      id: `WS-2026-${orderNum}`,
      createdAt: new Date().toISOString(),
      customer: {
        name: name.trim(),
        address: address.trim(),
        contact: contact.trim(),
      },
      paymentMethodId: payment.id,
      paymentMethodName: payment.name,
      status: "Pending",
      items: cart.items.map((item) => ({
        productId: item.id,
        brand: item.brand,
        name: item.name,
        size: item.size,
        format: item.format,
        price: item.price,
        qty: item.qty,
        image: item.image,
      })),
      subtotal: cart.subtotal,
      shippingFee: cart.shippingFee,
      total: cart.total,
      hasPreOrder: cart.hasPreOrder,
      isClientOrder: true,
    };

    this.state.orders.unshift(order);
    this.state.cart = [];

    if (saveDetails) {
      this.state.savedCustomer = {
        name: name.trim(),
        address: address.trim(),
        contact: contact.trim(),
        paymentMethodId: payment.id,
      };
    }

    this.save();
    return { ok: true, order };
  }

  reorderFromHistory(orderId) {
    const order = this.state.orders.find((o) => o.id === orderId);
    if (!order) return { ok: false, message: "Order not found." };

    let added = 0;
    const unavailable = [];
    for (const item of order.items) {
      const prod = this.state.products.find((p) => p.id === item.productId);
      if (prod && prod.active && prod.stock > 0) {
        const qty = Math.min(item.qty, prod.stock);
        const res = this.addToCart(prod.id, qty);
        if (res.ok) added += qty;
      } else {
        unavailable.push(item.name);
      }
    }

    if (added === 0) {
      return { ok: false, message: "Items from this order are currently out of stock." };
    }
    const note = unavailable.length ? ` (${unavailable.join(", ")} out of stock)` : "";
    return { ok: true, message: `Added ${added} item(s) to your bag for re-order${note}.` };
  }

  // --- Admin Auth ---
  loginAdmin(email, password) {
    const ok =
      email.trim().toLowerCase() === "admin@wilaandsniff.ph" &&
      password.trim() === "wila2026";
    if (ok) {
      this.state.adminLoggedIn = true;
      this.save();
    }
    return ok;
  }

  logoutAdmin() {
    this.state.adminLoggedIn = false;
    this.save();
  }

  // --- Admin Inventory ---
  adjustStock(productId, delta) {
    const p = this.state.products.find((x) => x.id === productId);
    if (!p) return;
    p.stock = Math.max(0, p.stock + delta);
    this.save();
  }

  toggleProductActive(productId) {
    const p = this.state.products.find((x) => x.id === productId);
    if (!p) return;
    p.active = !p.active;
    this.save();
  }

  saveProduct(productData) {
    if (productData.id) {
      const idx = this.state.products.findIndex((p) => p.id === productData.id);
      if (idx !== -1) {
        this.state.products[idx] = { ...this.state.products[idx], ...productData };
        this.save();
        return;
      }
    }
    const slug = `${productData.brand}-${productData.name}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "");
    const newProd = {
      id: `${slug}-${Date.now().toString().slice(-4)}`,
      brand: productData.brand,
      name: productData.name,
      size: productData.size,
      category: productData.category,
      format: productData.format,
      eta: productData.format === "Pre-Order" ? "2–3 weeks • Min. 50% DP" : undefined,
      price: Number(productData.price),
      stock: Number(productData.stock),
      active: true,
      featured: false,
      image: productData.image || "assets/images/studio-lounge.jpg",
      rating: 4.5,
      longevity: "7 h",
      sillage: "Moderate",
      dayPct: 65,
      description:
        productData.description ||
        "100% authentic fragrance curated by Wila & Sniff. Perfumery.",
      accords: [
        { label: "floral", pct: 86, color: "#DF7F9D" },
        { label: "musky", pct: 74, color: "#DEC8DB" },
        { label: "sweet", pct: 64, color: "#EB8D99" },
      ],
      notes: (productData.notes || "Bergamot, Rose, White Musk")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    };
    this.state.products.unshift(newProd);
    this.save();
  }

  // --- Admin Orders ---
  updateOrderStatus(orderId, newStatus) {
    const order = this.state.orders.find((o) => o.id === orderId);
    if (!order) return;
    const prev = order.status;
    if (prev === newStatus) return;

    // Restore stock if moving to Cancelled; re-deduct if un-cancelling
    if (prev !== "Cancelled" && newStatus === "Cancelled") {
      for (const item of order.items) {
        const prod = this.state.products.find((p) => p.id === item.productId);
        if (prod) prod.stock += item.qty;
      }
    } else if (prev === "Cancelled" && newStatus !== "Cancelled") {
      for (const item of order.items) {
        const prod = this.state.products.find((p) => p.id === item.productId);
        if (prod) prod.stock = Math.max(0, prod.stock - item.qty);
      }
    }

    order.status = newStatus;
    this.save();
  }

  // --- Admin Payment Options ---
  togglePaymentOption(paymentId) {
    const pm = this.state.paymentOptions.find((p) => p.id === paymentId);
    if (!pm) return;
    pm.enabled = !pm.enabled;
    this.save();
  }

  updatePaymentOption(paymentId, { name, subtitle, instructions }) {
    const pm = this.state.paymentOptions.find((p) => p.id === paymentId);
    if (!pm) return;
    pm.name = name.trim();
    pm.subtitle = subtitle.trim();
    pm.instructions = instructions.trim();
    this.save();
  }

  addPaymentOption({ name, subtitle, instructions }) {
    const id = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "") + "-" + Date.now().toString().slice(-3);
    this.state.paymentOptions.push({
      id,
      name: name.trim(),
      subtitle: subtitle.trim() || "Custom payment option",
      instructions: instructions.trim(),
      enabled: true,
      supportsPreOrder: true,
    });
    this.save();
  }
}

export const store = new Store();
