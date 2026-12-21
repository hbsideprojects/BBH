/**
 * Database (Cloudflare D1) set-up.
 * The tables are created automatically the first time they're needed,
 * so there are no commands to run by hand.
 */

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS enquiries (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     form_type TEXT NOT NULL, name TEXT, email TEXT, phone TEXT,
     company TEXT, location TEXT, boxes TEXT, message TEXT)`,

  // Places customers collect from: a partner bike shop or a locker
  `CREATE TABLE IF NOT EXISTS locations (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     name TEXT NOT NULL,
     city TEXT NOT NULL,
     kind TEXT NOT NULL DEFAULT 'shop',          -- 'shop' or 'locker'
     address TEXT,
     active INTEGER NOT NULL DEFAULT 1)`,

  // Each physical box. type is 'road-gravel' or 'tt-aero'
  `CREATE TABLE IF NOT EXISTS boxes (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     label TEXT NOT NULL,
     type TEXT NOT NULL,
     location_id INTEGER NOT NULL REFERENCES locations(id),
     active INTEGER NOT NULL DEFAULT 1)`,

  // status: pending (at Stripe checkout) -> confirmed (paid) | expired | cancelled
  `CREATE TABLE IF NOT EXISTS bookings (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     ref TEXT NOT NULL UNIQUE,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     status TEXT NOT NULL DEFAULT 'pending',
     box_id INTEGER NOT NULL REFERENCES boxes(id),
     location_id INTEGER NOT NULL REFERENCES locations(id),
     box_type TEXT NOT NULL,
     start_date TEXT NOT NULL,                    -- collection day, YYYY-MM-DD
     end_date TEXT NOT NULL,                      -- return day, YYYY-MM-DD
     hire_days INTEGER NOT NULL,
     price_pence INTEGER NOT NULL,
     name TEXT NOT NULL, email TEXT NOT NULL, phone TEXT,
     stripe_session_id TEXT,
     stripe_customer_id TEXT,
     stripe_payment_intent_id TEXT,
     stripe_payment_method_id TEXT,
     notes TEXT)`,
  `CREATE INDEX IF NOT EXISTS bookings_box_dates ON bookings (box_id, start_date, end_date)`,

  // Extra charges made to a saved card (damage, late return)
  `CREATE TABLE IF NOT EXISTS charges (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     booking_id INTEGER NOT NULL REFERENCES bookings(id),
     amount_pence INTEGER NOT NULL,
     reason TEXT NOT NULL,
     stripe_payment_intent_id TEXT,
     status TEXT NOT NULL)`,
];

let ready = false;

export async function ensureSchema(db) {
  if (ready) return;
  await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
  ready = true;
}
