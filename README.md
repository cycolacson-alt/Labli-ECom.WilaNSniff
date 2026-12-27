# Wila & Sniff. — E-Commerce Web App (Mock Prototype)

Responsive cross-platform web-based e-commerce prototype (**Android, iOS & Desktop**) designed in a **Mature Pink** luxury perfumery aesthetic for **Wila & Sniff.** (*100% Authentic Middle Eastern, Designer & Niche Perfumes — Quezon City*).

## Highlights

### Customer Side (Lazada-Style, No Registration Required)
- **Perfume Catalog & Scent Accords:** Browse **On-Hand Full Bottles**, **10ml Decants**, and **Pre-Order** items with Fragrantica-style Main Accords, Longevity, Sillage, and Notes.
- **Guest Checkout (No Sign-Up):** Collects **Full Name**, **Complete Delivery Address**, **Contact Number**, and **Payment Option**.
- **Save Details for Future Re-Orders:** One-checkbox save so returning customers get auto-filled checkout info.
- **Dynamic Admin-Controlled Payments:** Only shows payment methods enabled by the Admin/Owner.
- **Purchase History & 1-Tap Re-Order:** Tracks live order status synced with the Admin Panel and lets customers re-order previous scents in one tap.
- **QC Studio & Refund Policy:** Includes scheduled Quezon City tester visit info and the official Wila & Sniff. Refund & Return Policy.

### Admin / Owner Side (Single Admin Login)
- **Single Admin Login:** Pre-filled mock credentials for instant client demos:
  - **Email:** `admin@wilaandsniff.ph`
  - **Password:** `wila2026`
- **Monitoring Dashboard:** Real-time revenue, pending orders, stock totals, and low-stock alerts with quick `+5 Restock`.
- **Stocks & Catalog Tracking:** Add/edit perfumes, adjust live stock inline, toggle visibility, and auto-deduct stock on checkout (auto-restores if cancelled).
- **Order Processing & Complete Purchase History:** Search/filter all customer orders and update status (`Pending` → `Confirmed` → `Preparing` → `Shipped / Pickup Ready` → `Completed` / `Cancelled`).
- **Payment Options Manager:** Toggle payment methods ON/OFF, edit account instructions, or add new payment methods—updates customer checkout immediately.

## Running Locally
```bash
npm run dev
```
Or open `index.html` directly via any static web server (also ready for **GitHub Pages** directly from the `main` branch).
