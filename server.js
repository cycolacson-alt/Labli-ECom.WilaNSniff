import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import express from "express";
import { initializeApp as initializeAdminApp, getApps } from "firebase-admin/app";
import { getAuth as getAdminAuth } from "firebase-admin/auth";
import { getFirestore as getAdminFirestore } from "firebase-admin/firestore";
import {
  INITIAL_PRODUCTS,
  INITIAL_PAYMENT_OPTIONS,
  ORDER_STATUSES,
  SHIPPING_FEE,
  FREE_SHIPPING_THRESHOLD,
} from "./js/data.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const firebaseConfig = JSON.parse(
  fs.readFileSync(path.join(__dirname, "firebase-applet-config.json"), "utf8")
);

const adminApp = getApps().length
  ? getApps()[0]
  : initializeAdminApp({ projectId: firebaseConfig.projectId });

const adminAuth = getAdminAuth(adminApp);
const db = getAdminFirestore(adminApp, firebaseConfig.firestoreDatabaseId);

const app = express();
app.use(express.json({ limit: "1mb" }));

// ============================================================================
// Seed initial Wila & Sniff. catalog if Firestore is empty
// ============================================================================
let seedPromise = null;

async function ensureSeeded() {
  if (!seedPromise) {
    seedPromise = (async () => {
      const storeRef = db.collection("storeConfig").doc("main");
      const storeSnap = await storeRef.get();
      if (!storeSnap.exists) {
        await storeRef.set({
          storeName: "Wila & Sniff.",
          adminClaimed: false,
          shippingFee: SHIPPING_FEE,
          freeShippingThreshold: FREE_SHIPPING_THRESHOLD,
          updatedAt: new Date().toISOString(),
        });
      }

      const prodSnap = await db.collection("products").limit(1).get();
      if (prodSnap.empty) {
        const batch = db.batch();
        for (const p of INITIAL_PRODUCTS) {
          batch.set(db.collection("products").doc(p.id), {
            ...p,
            updatedAt: new Date().toISOString(),
          });
        }
        await batch.commit();
      }

      const paySnap = await db.collection("paymentOptions").limit(1).get();
      if (paySnap.empty) {
        const batch = db.batch();
        for (const pm of INITIAL_PAYMENT_OPTIONS) {
          batch.set(db.collection("paymentOptions").doc(pm.id), {
            ...pm,
            updatedAt: new Date().toISOString(),
          });
        }
        await batch.commit();
      } else {
        const walkinRef = db.collection("paymentOptions").doc("walkin");
        const walkinSnap = await walkinRef.get();
        if (walkinSnap.exists && walkinSnap.data().subtitle === "Pay when you pick up in Quezon City") {
          const latestWalkin = INITIAL_PAYMENT_OPTIONS.find((p) => p.id === "walkin");
          if (latestWalkin) {
            await walkinRef.update({
              subtitle: latestWalkin.subtitle,
              instructions: latestWalkin.instructions,
              updatedAt: new Date().toISOString(),
            });
          }
        }
      }
    })().catch((err) => {
      seedPromise = null;
      throw err;
    });
  }
  return seedPromise;
}

// ============================================================================
// Auth & Helpers
// ============================================================================
async function verifyFirebaseUser(req, res, next) {
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Sign in with Google required." });
  }
  try {
    const decoded = await adminAuth.verifyIdToken(header.slice(7));
    req.user = decoded;
    return next();
  } catch (err) {
    console.error("Token verification failed:", err.message);
    return res.status(401).json({ error: "Invalid or expired sign-in token." });
  }
}

async function requireClaimedAdmin(req, res, next) {
  const adminSnap = await db.collection("adminSettings").doc("main").get();
  if (!adminSnap.exists) {
    return res.status(403).json({ error: "Store Admin has not been claimed yet.", code: "ADMIN_UNCLAIMED" });
  }
  const settings = adminSnap.data();
  if (settings.adminUid !== req.user.uid) {
    return res.status(403).json({
      error: "Access restricted to the registered Store Admin account.",
      code: "NOT_ADMIN",
    });
  }
  req.adminSettings = settings;
  return next();
}

async function createNotification({ audience, clientToken = "", type, title, message, orderId = "" }) {
  const id = `notif_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
  const doc = {
    id,
    audience,
    clientToken,
    type,
    title: String(title).slice(0, 140),
    message: String(message).slice(0, 400),
    orderId,
    read: false,
    createdAt: new Date().toISOString(),
  };
  await db.collection("notifications").doc(id).set(doc);
  return doc;
}

// ============================================================================
// Public Storefront Endpoints (No Registration Required)
// ============================================================================
app.get("/api/storefront", async (_req, res) => {
  try {
    await ensureSeeded();
    const [storeSnap, prodSnap, paySnap] = await Promise.all([
      db.collection("storeConfig").doc("main").get(),
      db.collection("products").get(),
      db.collection("paymentOptions").get(),
    ]);

    const products = prodSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((p) => p.active !== false);
    const paymentOptions = paySnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((pm) => pm.enabled);

    res.json({
      storeConfig: storeSnap.data() || {
        storeName: "Wila & Sniff.",
        adminClaimed: false,
        shippingFee: SHIPPING_FEE,
        freeShippingThreshold: FREE_SHIPPING_THRESHOLD,
      },
      products,
      paymentOptions,
    });
  } catch (err) {
    console.error("GET /api/storefront error:", err);
    res.status(500).json({ error: "Unable to load store catalog." });
  }
});

// Guest Checkout — Atomic Stock Deduction + Order Record + Event Notifications
app.post("/api/orders", async (req, res) => {
  try {
    await ensureSeeded();
    const { clientToken, customer, paymentMethodId, items } = req.body || {};

    if (!clientToken || typeof clientToken !== "string" || clientToken.length < 8) {
      return res.status(400).json({ error: "Missing client session token." });
    }
    const name = String(customer?.name || "").trim();
    const address = String(customer?.address || "").trim();
    const contact = String(customer?.contact || "").trim();
    if (name.length < 2 || address.length < 8 || contact.length < 9) {
      return res.status(400).json({ error: "Please provide valid Name, Complete Address, and Contact Number." });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: "Your shopping bag is empty." });
    }

    const paySnap = await db.collection("paymentOptions").doc(String(paymentMethodId || "")).get();
    if (!paySnap.exists || !paySnap.data().enabled) {
      return res.status(400).json({ error: "Selected payment option is not currently active." });
    }
    const payment = { id: paySnap.id, ...paySnap.data() };

    const lowStockAlerts = [];
    const orderCode = `WS-${new Date().getFullYear()}-${String(Date.now()).slice(-4)}${crypto.randomInt(10, 99)}`;
    const orderId = orderCode;

    const createdOrder = await db.runTransaction(async (tx) => {
      const verifiedItems = [];
      let subtotal = 0;
      let hasPreOrder = false;

      // Read all products first in transaction
      const productRefs = items.map((i) => db.collection("products").doc(String(i.productId)));
      const productSnaps = await Promise.all(productRefs.map((ref) => tx.get(ref)));

      for (let idx = 0; idx < items.length; idx++) {
        const reqItem = items[idx];
        const qty = Math.max(1, Math.min(20, Math.floor(Number(reqItem.qty) || 1)));
        const snap = productSnaps[idx];
        if (!snap.exists) {
          throw new Error("One of the selected perfumes is no longer available.");
        }
        const prod = snap.data();
        if (!prod.active) {
          throw new Error(`${prod.name} is currently unavailable.`);
        }
        if (prod.stock < qty) {
          throw new Error(`Insufficient stock for ${prod.name} (${prod.stock} left).`);
        }

        const nextStock = prod.stock - qty;
        tx.update(productRefs[idx], {
          stock: nextStock,
          updatedAt: new Date().toISOString(),
        });

        if (nextStock <= 3) {
          lowStockAlerts.push({ brand: prod.brand, name: prod.name, stock: nextStock });
        }

        if (prod.format === "Pre-Order") hasPreOrder = true;
        subtotal += prod.price * qty;

        verifiedItems.push({
          productId: snap.id,
          brand: prod.brand,
          name: prod.name,
          size: prod.size,
          format: prod.format,
          price: prod.price,
          qty,
          image: prod.image,
        });
      }

      const shippingFee = subtotal >= FREE_SHIPPING_THRESHOLD ? 0 : SHIPPING_FEE;
      const total = subtotal + shippingFee;

      const orderDoc = {
        id: orderId,
        orderCode,
        clientToken: clientToken.slice(0, 80),
        customer: {
          name: name.slice(0, 120),
          address: address.slice(0, 300),
          contact: contact.slice(0, 40),
        },
        paymentMethodId: payment.id,
        paymentMethodName: payment.name,
        status: "Pending",
        items: verifiedItems,
        subtotal,
        shippingFee,
        total,
        hasPreOrder,
        createdAt: new Date().toISOString(),
      };

      tx.set(db.collection("orders").doc(orderId), orderDoc);
      return orderDoc;
    });

    // Fire Event Notifications (Admin + Customer + Low Stock)
    const itemSummary = createdOrder.items.map((i) => `${i.qty}× ${i.brand} ${i.name}`).join(", ");
    await Promise.all([
      createNotification({
        audience: "admin",
        type: createdOrder.hasPreOrder ? "preorder" : "new_order",
        title: createdOrder.hasPreOrder
          ? `New Pre-Order: ${createdOrder.orderCode}`
          : `New Order: ${createdOrder.orderCode}`,
        message: `${createdOrder.customer.name} ordered ${itemSummary} (₱${createdOrder.total.toLocaleString("en-PH")}) via ${createdOrder.paymentMethodName}.`,
        orderId: createdOrder.id,
      }),
      createNotification({
        audience: "customer",
        clientToken: createdOrder.clientToken,
        type: "order_status",
        title: `Order Received: ${createdOrder.orderCode}`,
        message: `Thank you, ${createdOrder.customer.name}! Your order (${itemSummary}) is now Pending confirmation.`,
        orderId: createdOrder.id,
      }),
      ...lowStockAlerts.map((ls) =>
        createNotification({
          audience: "admin",
          type: "low_stock",
          title: ls.stock === 0 ? `Out of Stock: ${ls.name}` : `Low Stock Alert: ${ls.name}`,
          message: `${ls.brand} ${ls.name} now has ${ls.stock} unit(s) left in inventory.`,
        })
      ),
    ]);

    res.status(201).json({ order: createdOrder });
  } catch (err) {
    console.error("POST /api/orders error:", err.message);
    res.status(400).json({ error: err.message || "Unable to place order." });
  }
});

// Customer's Own Order History (scoped strictly by device clientToken)
app.get("/api/orders/history", async (req, res) => {
  try {
    const clientToken = String(req.query.clientToken || "").trim();
    if (clientToken.length < 8) {
      return res.json({ orders: [] });
    }
    const snap = await db
      .collection("orders")
      .where("clientToken", "==", clientToken)
      .get();

    const orders = snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));

    res.json({ orders });
  } catch (err) {
    console.error("GET /api/orders/history error:", err);
    res.status(500).json({ error: "Unable to load order history." });
  }
});

// Customer's Own Event Notifications
app.get("/api/notifications/customer", async (req, res) => {
  try {
    const clientToken = String(req.query.clientToken || "").trim();
    if (clientToken.length < 8) {
      return res.json({ notifications: [] });
    }
    const snap = await db
      .collection("notifications")
      .where("clientToken", "==", clientToken)
      .get();

    const notifications = snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((n) => n.audience === "customer")
      .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""))
      .slice(0, 30);

    res.json({ notifications });
  } catch (err) {
    console.error("GET /api/notifications/customer error:", err);
    res.status(500).json({ error: "Unable to load notifications." });
  }
});

app.post("/api/notifications/customer/read", async (req, res) => {
  try {
    const clientToken = String(req.body?.clientToken || "").trim();
    if (clientToken.length < 8) return res.json({ ok: true });
    const snap = await db
      .collection("notifications")
      .where("clientToken", "==", clientToken)
      .get();

    const batch = db.batch();
    for (const d of snap.docs) {
      if (d.data().audience === "customer" && !d.data().read) {
        batch.update(d.ref, { read: true });
      }
    }
    await batch.commit();
    res.json({ ok: true });
  } catch (err) {
    console.error("POST /api/notifications/customer/read error:", err);
    res.status(500).json({ error: "Unable to mark notifications read." });
  }
});

// ============================================================================
// Single Admin 1st-Setup Claim & Admin Endpoints (Firebase Auth Verified)
// ============================================================================
app.get("/api/admin/status", verifyFirebaseUser, async (req, res) => {
  try {
    await ensureSeeded();
    const adminSnap = await db.collection("adminSettings").doc("main").get();
    if (!adminSnap.exists) {
      return res.json({
        adminClaimed: false,
        isAdmin: false,
        user: { uid: req.user.uid, email: req.user.email, name: req.user.name || "" },
      });
    }
    const data = adminSnap.data();
    const isAdmin = data.adminUid === req.user.uid;
    res.json({
      adminClaimed: true,
      isAdmin,
      adminSettings: isAdmin ? data : null,
      user: { uid: req.user.uid, email: req.user.email, name: req.user.name || "" },
    });
  } catch (err) {
    console.error("GET /api/admin/status error:", err);
    res.status(500).json({ error: "Unable to check admin status." });
  }
});

app.post("/api/admin/claim", verifyFirebaseUser, async (req, res) => {
  try {
    await ensureSeeded();
    const notificationEmail = String(req.body?.notificationEmail || req.user.email || "").trim();
    const adminRef = db.collection("adminSettings").doc("main");
    const storeRef = db.collection("storeConfig").doc("main");

    const claimedSettings = await db.runTransaction(async (tx) => {
      const existing = await tx.get(adminRef);
      if (existing.exists) {
        throw new Error("A Store Admin has already been registered for Wila & Sniff.");
      }
      const settings = {
        adminUid: req.user.uid,
        adminEmail: req.user.email || "",
        adminName: req.user.name || "Store Owner",
        notificationEmail: notificationEmail || req.user.email || "",
        claimedAt: new Date().toISOString(),
      };
      tx.set(adminRef, settings);
      tx.set(storeRef, { adminClaimed: true, updatedAt: new Date().toISOString() }, { merge: true });
      return settings;
    });

    await createNotification({
      audience: "admin",
      type: "admin_setup",
      title: "Store Admin Setup Complete",
      message: `${claimedSettings.adminEmail} is now the single registered Admin for Wila & Sniff. Notification email: ${claimedSettings.notificationEmail}.`,
    });

    res.status(201).json({ adminSettings: claimedSettings });
  } catch (err) {
    console.error("POST /api/admin/claim error:", err.message);
    res.status(409).json({ error: err.message });
  }
});

app.get("/api/admin/bootstrap", verifyFirebaseUser, requireClaimedAdmin, async (req, res) => {
  try {
    const [prodSnap, paySnap, ordSnap, notifSnap] = await Promise.all([
      db.collection("products").get(),
      db.collection("paymentOptions").get(),
      db.collection("orders").get(),
      db.collection("notifications").where("audience", "==", "admin").get(),
    ]);

    res.json({
      adminSettings: req.adminSettings,
      products: prodSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
      paymentOptions: paySnap.docs.map((d) => ({ id: d.id, ...d.data() })),
      orders: ordSnap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || "")),
      notifications: notifSnap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""))
        .slice(0, 40),
    });
  } catch (err) {
    console.error("GET /api/admin/bootstrap error:", err);
    res.status(500).json({ error: "Unable to load admin workspace." });
  }
});

// Admin: Update notification email
app.patch("/api/admin/settings", verifyFirebaseUser, requireClaimedAdmin, async (req, res) => {
  try {
    const notificationEmail = String(req.body?.notificationEmail || "").trim();
    if (!notificationEmail || !notificationEmail.includes("@")) {
      return res.status(400).json({ error: "Please enter a valid notification email." });
    }
    await db.collection("adminSettings").doc("main").update({
      notificationEmail: notificationEmail.slice(0, 160),
      updatedAt: new Date().toISOString(),
    });
    res.json({ ok: true, notificationEmail });
  } catch (err) {
    res.status(500).json({ error: "Unable to update settings." });
  }
});

// Admin: Mark notifications read
app.post("/api/admin/notifications/read", verifyFirebaseUser, requireClaimedAdmin, async (_req, res) => {
  try {
    const snap = await db.collection("notifications").where("audience", "==", "admin").get();
    const batch = db.batch();
    for (const d of snap.docs) {
      if (!d.data().read) batch.update(d.ref, { read: true });
    }
    await batch.commit();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Unable to mark notifications read." });
  }
});

// Admin: Create or Update Perfume
app.post("/api/admin/products", verifyFirebaseUser, requireClaimedAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const brand = String(body.brand || "").trim();
    const name = String(body.name || "").trim();
    const size = String(body.size || "").trim();
    const price = Number(body.price);
    const stock = Math.max(0, Math.floor(Number(body.stock) || 0));

    if (!brand || !name || !size || !Number.isFinite(price) || price <= 0) {
      return res.status(400).json({ error: "Brand, name, size, and valid price are required." });
    }

    const id =
      body.id ||
      `${brand}-${name}`
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/(^-|-$)/g, "") +
        "-" +
        Date.now().toString().slice(-4);

    const ref = db.collection("products").doc(id);
    const existing = await ref.get();

    const notesArr = Array.isArray(body.notes)
      ? body.notes
      : String(body.notes || "Bergamot, Rose, White Musk")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);

    const payload = {
      ...(existing.exists ? existing.data() : {}),
      id,
      brand,
      name,
      size,
      category: body.category || "Niche",
      format: body.format || "On-Hand",
      eta: body.format === "Pre-Order" ? "2–3 weeks • Min. 50% DP" : "",
      price,
      stock,
      active: existing.exists ? existing.data().active : true,
      featured: existing.exists ? existing.data().featured : false,
      image: body.image || "assets/images/studio-lounge.jpg",
      rating: existing.exists ? existing.data().rating : 4.5,
      longevity: existing.exists ? existing.data().longevity : "7 h",
      sillage: existing.exists ? existing.data().sillage : "Moderate",
      dayPct: existing.exists ? existing.data().dayPct : 65,
      description: String(body.description || "100% authentic fragrance curated by Wila & Sniff. Perfumery."),
      accords: existing.exists
        ? existing.data().accords
        : [
            { label: "floral", pct: 86, color: "#DF7F9D" },
            { label: "musky", pct: 74, color: "#DEC8DB" },
            { label: "sweet", pct: 64, color: "#EB8D99" },
          ],
      notes: notesArr,
      updatedAt: new Date().toISOString(),
    };

    await ref.set(payload, { merge: true });
    res.json({ product: payload });
  } catch (err) {
    console.error("POST /api/admin/products error:", err);
    res.status(500).json({ error: "Unable to save perfume." });
  }
});

// Admin: Adjust Stock or Toggle Visibility
app.patch("/api/admin/products/:id", verifyFirebaseUser, requireClaimedAdmin, async (req, res) => {
  try {
    const ref = db.collection("products").doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: "Perfume not found." });

    const data = snap.data();
    const updates = { updatedAt: new Date().toISOString() };

    if (typeof req.body?.stockDelta === "number") {
      updates.stock = Math.max(0, (data.stock || 0) + req.body.stockDelta);
    }
    if (typeof req.body?.active === "boolean") {
      updates.active = req.body.active;
    }

    await ref.update(updates);
    res.json({ ok: true, id: req.params.id, ...updates });
  } catch (err) {
    res.status(500).json({ error: "Unable to update product." });
  }
});

// Admin: Update Order Status + Auto-Restore Stock on Cancel + Notify Customer
app.patch("/api/admin/orders/:id/status", verifyFirebaseUser, requireClaimedAdmin, async (req, res) => {
  try {
    const newStatus = String(req.body?.status || "");
    if (!ORDER_STATUSES.includes(newStatus)) {
      return res.status(400).json({ error: "Invalid order status." });
    }

    const orderRef = db.collection("orders").doc(req.params.id);
    const updatedOrder = await db.runTransaction(async (tx) => {
      const snap = await tx.get(orderRef);
      if (!snap.exists) throw new Error("Order not found.");
      const order = snap.data();
      const prevStatus = order.status;
      if (prevStatus === newStatus) return order;

      // Stock adjustment on Cancel / Un-cancel
      if (prevStatus !== "Cancelled" && newStatus === "Cancelled") {
        for (const item of order.items || []) {
          const pRef = db.collection("products").doc(item.productId);
          const pSnap = await tx.get(pRef);
          if (pSnap.exists) {
            tx.update(pRef, { stock: (pSnap.data().stock || 0) + item.qty });
          }
        }
      } else if (prevStatus === "Cancelled" && newStatus !== "Cancelled") {
        for (const item of order.items || []) {
          const pRef = db.collection("products").doc(item.productId);
          const pSnap = await tx.get(pRef);
          if (pSnap.exists) {
            tx.update(pRef, { stock: Math.max(0, (pSnap.data().stock || 0) - item.qty) });
          }
        }
      }

      tx.update(orderRef, { status: newStatus, updatedAt: new Date().toISOString() });
      return { ...order, status: newStatus };
    });

    await createNotification({
      audience: "customer",
      clientToken: updatedOrder.clientToken || "",
      type: newStatus === "Cancelled" ? "order_cancelled" : "order_status",
      title: `Order ${updatedOrder.orderCode || updatedOrder.id}: ${newStatus}`,
      message:
        newStatus === "Shipped / Pickup Ready"
          ? `Great news, ${updatedOrder.customer?.name}! Your Wila & Sniff. order is now Shipped / Ready for Pickup.`
          : newStatus === "Completed"
          ? `Your Wila & Sniff. order is Completed. Enjoy your new scent!`
          : `Your order status has been updated to ${newStatus}.`,
      orderId: updatedOrder.id,
    });

    res.json({ order: updatedOrder });
  } catch (err) {
    console.error("PATCH /api/admin/orders/:id/status error:", err);
    res.status(400).json({ error: err.message || "Unable to update order status." });
  }
});

// Admin: Create / Update / Toggle Payment Options
app.post("/api/admin/payments", verifyFirebaseUser, requireClaimedAdmin, async (req, res) => {
  try {
    const { id, name, subtitle, instructions } = req.body || {};
    if (!name || !instructions) {
      return res.status(400).json({ error: "Payment name and instructions are required." });
    }
    const payId =
      id ||
      String(name)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/(^-|-$)/g, "") +
        "-" +
        Date.now().toString().slice(-3);

    const ref = db.collection("paymentOptions").doc(payId);
    const snap = await ref.get();
    const payload = {
      id: payId,
      name: String(name).trim().slice(0, 80),
      subtitle: String(subtitle || "Custom payment method").trim().slice(0, 140),
      instructions: String(instructions).trim().slice(0, 400),
      enabled: snap.exists ? snap.data().enabled : true,
      supportsPreOrder: true,
      updatedAt: new Date().toISOString(),
    };
    await ref.set(payload, { merge: true });
    res.json({ paymentOption: payload });
  } catch (err) {
    res.status(500).json({ error: "Unable to save payment option." });
  }
});

app.patch("/api/admin/payments/:id", verifyFirebaseUser, requireClaimedAdmin, async (req, res) => {
  try {
    const ref = db.collection("paymentOptions").doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: "Payment option not found." });
    const enabled = Boolean(req.body?.enabled);
    await ref.update({ enabled, updatedAt: new Date().toISOString() });
    res.json({ ok: true, id: req.params.id, enabled });
  } catch (err) {
    res.status(500).json({ error: "Unable to toggle payment option." });
  }
});

// ============================================================================
// Static Frontend Serving (SPA + Assets)
// ============================================================================
app.use("/assets", express.static(path.join(__dirname, "assets")));
app.use("/js", express.static(path.join(__dirname, "js")));
app.get("/styles.css", (_req, res) => res.sendFile(path.join(__dirname, "styles.css")));
app.get("/manifest.webmanifest", (_req, res) => {
  res.type("application/manifest+json");
  res.sendFile(path.join(__dirname, "manifest.webmanifest"));
});
app.get("/sw.js", (_req, res) => {
  res.type("application/javascript");
  res.setHeader("Cache-Control", "no-cache");
  res.sendFile(path.join(__dirname, "sw.js"));
});
app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "index.html")));

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.K_SERVICE ? "0.0.0.0" : "127.0.0.1";

app.listen(PORT, HOST, () => {
  console.log(`Wila & Sniff. server listening on http://localhost:${PORT}`);
});
