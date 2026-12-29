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

  // Dates when nobody can collect or return (holidays, shop closures).
  // location_id empty = applies to every collection point.
  `CREATE TABLE IF NOT EXISTS blocked_periods (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     start_date TEXT NOT NULL,                    -- first blocked day, YYYY-MM-DD
     end_date TEXT NOT NULL,                      -- last blocked day, YYYY-MM-DD
     location_id INTEGER REFERENCES locations(id),
     reason TEXT)`,

  // Settings Hugo can change in /admin, e.g. my_days = '1,4,5' (days he can move boxes)
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,

  // Timeline of each booking: NFC taps, shop check-ins and Hugo's manual marks.
  // event: collected | collected_at_place | dropped_off | dropped_off_at_place | checked_ok | checked_damaged
  // source: customer | shop | admin
  `CREATE TABLE IF NOT EXISTS booking_events (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     booking_id INTEGER NOT NULL REFERENCES bookings(id),
     at TEXT NOT NULL DEFAULT (datetime('now')),
     event TEXT NOT NULL,
     source TEXT NOT NULL,
     location_id INTEGER,
     note TEXT)`,
  `CREATE INDEX IF NOT EXISTS booking_events_booking ON booking_events (booking_id)`,

  // Wrong shop PINs, to lock out guessing (10 tries an hour per place)
  `CREATE TABLE IF NOT EXISTS pin_attempts (
     location_id INTEGER NOT NULL, at TEXT NOT NULL DEFAULT (datetime('now')))`,

  // Wrong pick-up codes, per phone ("d:<id>") and per internet address ("i:<ip>")
  `CREATE TABLE IF NOT EXISTS tap_attempts (
     who TEXT NOT NULL, at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE INDEX IF NOT EXISTS tap_attempts_at ON tap_attempts (at)`,

  // Every time a box is added or moved between collection points
  `CREATE TABLE IF NOT EXISTS box_moves (
     id INTEGER PRIMARY KEY AUTOINCREMENT, box_id INTEGER NOT NULL, from_location_id INTEGER,
     to_location_id INTEGER NOT NULL, note TEXT, at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE INDEX IF NOT EXISTS box_moves_box ON box_moves (box_id)`,
];

// Columns added after the first version. Adding a column that already
// exists fails harmlessly, so each one is tried on its own.
const ADDED_COLUMNS = [
  `ALTER TABLE bookings ADD COLUMN collected_at TEXT`,
  `ALTER TABLE bookings ADD COLUMN returned_at TEXT`,
  // Days a collection point is open, e.g. '1,4,5' = Mon, Thu, Fri. Empty = default for its kind.
  `ALTER TABLE locations ADD COLUMN open_days TEXT`,
  // NFC: each box and each collection point gets a random code for its tag link
  `ALTER TABLE boxes ADD COLUMN tag_code TEXT`,
  `ALTER TABLE locations ADD COLUMN tag_code TEXT`,
  `ALTER TABLE locations ADD COLUMN pin_hash TEXT`,           // shop staff PIN, hashed
  `ALTER TABLE bookings ADD COLUMN dropped_off_at TEXT`,      // customer says it's back (tap)
  `ALTER TABLE bookings ADD COLUMN return_condition TEXT`,    // 'ok' or 'damaged' once checked
  `ALTER TABLE bookings ADD COLUMN pickup_code TEXT`,         // 6 digits, typed after tapping the box
  // Opening hours per weekday, e.g. {"1":"10:00-17:00","6":"10:00-16:00"}. Empty = default for its kind.
  `ALTER TABLE locations ADD COLUMN open_hours TEXT`,
  // Tracker share link pasted by Hugo after collection (Find My / Find Hub, lasts 7 days)
  `ALTER TABLE bookings ADD COLUMN tracker_url TEXT`,
  `ALTER TABLE bookings ADD COLUMN tracker_set_at TEXT`,
  `ALTER TABLE bookings ADD COLUMN tracker_reminded_at TEXT`,
];

let ready = false;

export async function ensureSchema(db) {
  if (ready) return;
  await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
  for (const sql of ADDED_COLUMNS) {
    try { await db.prepare(sql).run(); } catch { /* already there */ }
  }
  ready = true;
}
