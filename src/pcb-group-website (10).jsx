import { useState, useEffect, useRef, useCallback } from "react";
import { supabase } from "./supabaseClient";
import { GOOGLE_MAPS_KEY } from "./googleKey";


// ─────────────────────────────────────────────────────────────
// SUPABASE <-> APP FIELD MAPPING HELPERS
// DB columns are snake_case; the app's objects are camelCase.
// These convert both directions so the rest of the app code
// (forms, cards, etc.) never has to change.
// ─────────────────────────────────────────────────────────────
const toDbClient = c => ({
  id: c.id, full_name: c.fullName, phones: c.phones || [],
  emails: c.emails || [], address: c.address || "", notes: c.notes || "",
  created_at: c.createdAt || new Date().toISOString().slice(0, 10),
  created_by: c.createdBy || null,
});
const fromDbClient = r => ({
  id: r.id, fullName: r.full_name, phones: r.phones || [],
  emails: r.emails || [], address: r.address || "", notes: r.notes || "",
  createdAt: r.created_at, createdBy: r.created_by,
});

const toDbOrg = o => ({
  id: o.id, name: o.name, sponsor: o.sponsor || "", sponsor2: o.sponsor2 || "",
  office_contact: o.officeContact || "", mgmt_contact: o.mgmtContact || "",
  assistance: o.assistance || "", loan_officer: o.loanOfficer || "",
  address: o.address || "", entity_type: o.entityType || "LLC",
  phones: o.phones || [], emails: o.emails || [],
  created_by: o.createdBy || null,
});
const fromDbOrg = r => ({
  id: r.id, name: r.name, sponsor: r.sponsor, sponsor2: r.sponsor2,
  officeContact: r.office_contact, mgmtContact: r.mgmt_contact,
  assistance: r.assistance, loanOfficer: r.loan_officer,
  address: r.address, entityType: r.entity_type,
  phones: r.phones || [], emails: r.emails || [], createdBy: r.created_by,
});

const toDbDeal = d => ({
  id: d.id, contact_id: d.contactId || null, org_id: d.orgId || null,
  address: d.address || "", value: d.value || 0, closing_date: d.closingDate || "",
  created_by: d.createdBy || null, deal_type: d.dealType || "Regular",
  deal_stage: d.dealStage || "intake", payment_amount: d.paymentAmount || 0,
  visible_to: d.visibleTo || "all", notes: d.notes || "",
  created_at: d.createdAt || new Date().toISOString().slice(0, 10),
  deal_notes: d.dealNotes || [], deal_files: d.dealFiles || {},
  paid_workers: d.paidWorkers || {},
});
const fromDbDeal = r => ({
  id: r.id, contactId: r.contact_id, orgId: r.org_id,
  address: r.address, value: r.value, closingDate: r.closing_date,
  createdBy: r.created_by, dealType: r.deal_type, dealStage: r.deal_stage,
  paymentAmount: r.payment_amount, visibleTo: r.visible_to, notes: r.notes,
  createdAt: r.created_at, dealNotes: r.deal_notes || [],
  dealFiles: r.deal_files || { folders: [], rootFiles: [] },
  paidWorkers: r.paid_workers || {},
});

const toDbLender = l => ({
  id: l.id, name: l.name || "", loan_officer: l.loanOfficer || "", category: l.category || "",
  location: l.location || "", locations: Array.isArray(l.locations) ? l.locations : (l.location ? [l.location] : []),
  email: l.email || "", emails: l.emails || [], phones: l.phones || [],
  assistant_name: l.assistantName || "", assistant_phones: l.assistantPhones || [], assistant_emails: l.assistantEmails || [],
  lender_type: l.lenderType || "", notes: l.notes || "",
  rate: l.rate || 0, min_loan: l.minLoan || 0, max_loan: l.maxLoan || 0,
  address: l.address || "", city: l.city || "", created_by: l.createdBy || null,
  terms_file_name: l.termsFileName || "", terms_file_data: l.termsFileData || null,
  created_at: l.createdAt || new Date().toISOString().slice(0, 10),
});
const fromDbLender = r => {
  const locs = Array.isArray(r.locations) && r.locations.length ? r.locations : (r.location ? [r.location] : []);
  return {
    id: r.id, name: r.name || "", loanOfficer: r.loan_officer || "", category: r.category, location: r.location || "",
    locations: locs,
    email: r.email || "", emails: r.emails || [], phones: r.phones || [],
    assistantName: r.assistant_name || "", assistantPhones: r.assistant_phones || [], assistantEmails: r.assistant_emails || [],
    lenderType: r.lender_type, notes: r.notes,
    rate: r.rate, minLoan: r.min_loan, maxLoan: r.max_loan,
    address: r.address || "", city: r.city || "", createdBy: r.created_by,
    termsFileName: r.terms_file_name, termsFileData: r.terms_file_data,
    createdAt: r.created_at,
  };
};

const fromDbWorker = r => ({ ...r });

// ─────────────────────────────────────────────────────────────
// RESILIENT SAVE — used by every "Save" handler (lenders, clients,
// orgs, deals). If Postgres rejects the write because a column doesn't
// exist yet (stale schema cache) or a value's type doesn't match the
// column (e.g. a plain name landing in a uuid column), this strips
// just that one field and retries — so the record always saves with
// whatever columns the table can actually accept, instead of failing
// outright. Returns { error: null } on success, or { error: message }
// if nothing could be saved at all.
// ─────────────────────────────────────────────────────────────
// Contacts, organizations and deals use number IDs in the database
const newNumericId = () => Date.now() * 1000 + Math.floor(Math.random() * 1000);

async function upsertResilient(table, payload) {
  let p = { ...payload };
  for (let attempt = 0; attempt < 15; attempt++) {
    const { error } = await supabase.from(table).upsert(p);
    if (!error) return { error: null };
    const msg = error.message || "";
    const missingCol = /Could not find the '(\w+)' column/.exec(msg);
    if (missingCol && missingCol[1] in p) {
      const { [missingCol[1]]: _drop, ...rest } = p;
      p = rest;
      continue; // retry without that column
    }
    const badValue = /invalid input syntax for type \w+: "([^"]*)"|invalid input syntax for type \w+: '([^']*)'/.exec(msg);
    if (badValue) {
      const offending = badValue[1] !== undefined ? badValue[1] : badValue[2];
      const culpritKey = Object.keys(p).find(k => String(p[k]) === offending);
      if (culpritKey) {
        const { [culpritKey]: _drop, ...rest } = p;
        p = rest;
        continue; // retry without the field that had the wrong type
      }
    }
    return { error: msg }; // not a pattern we can auto-fix
  }
  return { error: "Could not sync after multiple attempts — too many incompatible columns." };
}

// ─────────────────────────────────────────────────────────────
// GOOGLE MAPS CONFIG
// ─────────────────────────────────────────────────────────────
const GOOGLE_API_KEY =
  GOOGLE_MAPS_KEY ||
  (typeof import.meta !== "undefined" && import.meta.env &&
    (import.meta.env.VITE_GOOGLE_API_KEY || import.meta.env.VITE_GOOGLE_MAPS_API_KEY)) ||
  (typeof process !== "undefined" && process.env && process.env.REACT_APP_GOOGLE_API_KEY) ||
  "";

// Secure login gateway (enforces 4 tries, then a 15 minute lock)
const LOGIN_GATEWAY_URL = "https://hplqwdimaxjapgtbihrn.supabase.co/functions/v1/login";
const ACCOUNT_URL = "https://hplqwdimaxjapgtbihrn.supabase.co/functions/v1/account-reset";

// ─────────────────────────────────────────────────────────────
// BRAND TOKENS
// ─────────────────────────────────────────────────────────────
const C = {
  gold:        "#C7B89A",
  ivory:       "#E7E1D4",
  charcoal:    "#1A1A1A",
  goldDark:    "#A89878",
  goldLight:   "#DDD0B8",
  ivoryDark:   "#CFC8B8",
  bg:          "#F4F0E8",
  danger:      "#c0392b",
  dangerLight: "#fdf0ef",
  success:     "#2d7a4f",
  successLight:"#edf7f2",
  warning:     "#b8762a",
  warningLight:"#fef8ee",
  info:        "#2c5f8a",
  infoLight:   "#eef4fb",
};

// ─────────────────────────────────────────────────────────────
// DEAL STAGES
// ─────────────────────────────────────────────────────────────
const DEAL_STAGES = [
  { id: "intake",       label: "Initial Intake & Preparation", color: "#6B7280", bg: "#F3F4F6", icon: "📥" },
  { id: "quote",        label: "Lender Quote Requests",        color: "#B8762A", bg: "#FEF8EE", icon: "💬" },
  { id: "term_sheet",   label: "Term Sheet Review",            color: "#8B5CF6", bg: "#F5F3FF", icon: "📄" },
  { id: "underwriting", label: "Lender Underwriting",          color: "#2C5F8A", bg: "#EEF4FB", icon: "🔍" },
  { id: "reports",      label: "Order & Review Reports",       color: "#B45309", bg: "#FFFBEB", icon: "📊" },
  { id: "commitment",   label: "Loan Commitment Issued",       color: "#2D7A4F", bg: "#EDF7F2", icon: "✅" },
  { id: "pre_closing",  label: "Pre-Closing Checklist",        color: "#1D4ED8", bg: "#EFF6FF", icon: "☑️" },
  { id: "closed",       label: "Approval & Closing",           color: "#92400E", bg: "#FEF3C7", icon: "🏆" },
  { id: "completed",    label: "Completed",                    color: "#059669", bg: "#D1FAE5", icon: "✓" },
  { id: "cancelled",    label: "Cancelled",                    color: "#991B1B", bg: "#FEE2E2", icon: "✗" },
];

const PAYMENT_STATUSES = [
  { id: "not_paid",    label: "Not Paid",    color: C.danger },
  { id: "partial",     label: "Partial",     color: C.warning },
  { id: "paid",        label: "Paid",        color: C.success },
  { id: "refunded",    label: "Refunded",    color: "#6B7280" },
];

// ─────────────────────────────────────────────────────────────
// LENDER CATEGORIES / LOCATIONS — static config (not stored data)
// ─────────────────────────────────────────────────────────────
const CATEGORIES   = ["Permanent", "Bridge to Perm", "Construction", "Owner Occupied", "Hard Money"];
const LOCATIONS    = ["All Locations", "California", "Texas", "New York", "Florida"];

// Category-conditional lender type mapping
const LENDER_TYPES_BY_CATEGORY = {
  "Permanent":      ["Banks", "Credit Union", "CMBS", "Life Co", "Agency (Fannie Mae and Freddie Mac)"],
  "Bridge to Perm": ["Traditional Lender", "Balance Sheet Lender"],
  "Construction":   ["Bank", "Hard Money", "Private Lender"],
  "Owner Occupied": ["SBA 504", "SBA 7A", "Conventional"],
  "Hard Money":     ["Private Lender", "Hard Money Lender", "Bridge Lender"],
};
const getLenderTypes = cat => LENDER_TYPES_BY_CATEGORY[cat] || ["Other"];
// Legacy flat list kept for search/display compatibility
const LENDER_TYPES = [...new Set(Object.values(LENDER_TYPES_BY_CATEGORY).flat())];

// ─────────────────────────────────────────────────────────────
// GLOBAL STYLES
// ─────────────────────────────────────────────────────────────
const GlobalStyles = () => {
  useEffect(() => {
    const style = document.createElement("style");
    style.textContent = `
      * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
      body { margin: 0; font-family: 'Georgia', serif; background: ${C.bg}; overflow-x: hidden; }
      input, select, textarea, button { font-family: 'Georgia', serif; }
      ::-webkit-scrollbar { width: 6px; height: 6px; }
      ::-webkit-scrollbar-track { background: transparent; }
      ::-webkit-scrollbar-thumb { background: ${C.ivoryDark}; border-radius: 3px; }
      @keyframes fadeSlideUp { from { opacity: 0; transform: translateY(16px); } to { opacity: 1; transform: translateY(0); } }
      @keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
      @keyframes shimmer { 0%{background-position:-200% 0} 100%{background-position:200% 0} }
      @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:.5} }
      .anim-fade-up { animation: fadeSlideUp 0.35s ease both; }
      .anim-fade { animation: fadeIn 0.25s ease both; }
      .card-hover { transition: box-shadow 0.2s, transform 0.2s; }
      .card-hover:hover { box-shadow: 0 8px 32px rgba(0,0,0,0.10); transform: translateY(-1px); }
      .btn-transition { transition: background 0.18s, opacity 0.18s, transform 0.12s; }
      .btn-transition:active { transform: scale(0.97); }
      input::placeholder, textarea::placeholder { color: #bbb; }
      @media (max-width: 640px) {
        .hide-mobile { display: none !important; }
        .stack-mobile { flex-direction: column !important; }
        .full-mobile { width: 100% !important; }
        .pad-mobile { padding: 16px !important; }
      }
    `;
    document.head.appendChild(style);
    return () => document.head.removeChild(style);
  }, []);
  return null;
};

// ─────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────
const fmt$ = v => v ? `$${Number(v).toLocaleString()}` : "—";
const stageInfo = id => DEAL_STAGES.find(s => s.id === id) || DEAL_STAGES[0];
const payInfo   = id => PAYMENT_STATUSES.find(s => s.id === id) || PAYMENT_STATUSES[0];

function StageBadge({ stageId, small }) {
  const s = stageInfo(stageId);
  return (
    <span style={{
      display: "inline-flex", alignItems: "center", gap: 5,
      background: s.bg, color: s.color,
      padding: small ? "3px 8px" : "5px 11px",
      borderRadius: 20, fontSize: small ? 10 : 11,
      fontFamily: "Georgia, serif", letterSpacing: 0.5,
      fontWeight: "bold", whiteSpace: "nowrap",
      border: `1px solid ${s.color}33`,
    }}>
      <span style={{ fontSize: small ? 9 : 11 }}>{s.icon}</span>
      {s.label}
    </span>
  );
}

function PayBadge({ statusId, small }) {
  const p = payInfo(statusId);
  return (
    <span style={{
      display: "inline-flex", alignItems: "center", gap: 4,
      background: `${p.color}18`, color: p.color,
      padding: small ? "3px 8px" : "4px 10px",
      borderRadius: 20, fontSize: small ? 10 : 11,
      fontFamily: "Georgia, serif", letterSpacing: 0.5,
      border: `1px solid ${p.color}33`,
    }}>
      {p.label}
    </span>
  );
}

// ─────────────────────────────────────────────────────────────
// PCB LOGO
// ─────────────────────────────────────────────────────────────
function PCBLogo({ size = 120, darkBg = false }) {
  return (
    <img src="/pcb-logo.png" alt="PCB Group"
      style={{
        width: size, height: "auto", display: "block", objectFit: "contain",
        filter: darkBg ? "brightness(0) invert(1) sepia(1) saturate(1.1) hue-rotate(3deg) opacity(0.90)" : "none",
      }}
    />
  );
}

function EyeIcon({ open }) {
  return open ? (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>
    </svg>
  ) : (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/>
      <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/>
      <line x1="1" y1="1" x2="23" y2="23"/>
    </svg>
  );
}

// ─────────────────────────────────────────────────────────────
// MODAL BASE
// ─────────────────────────────────────────────────────────────
function Modal({ onClose, children, maxWidth = 520 }) {
  return (
    <div className="anim-fade" style={{
      position: "fixed", inset: 0, zIndex: 2000,
      background: "rgba(0,0,0,0.55)", backdropFilter: "blur(3px)",
      display: "flex", alignItems: "flex-end", justifyContent: "center",
      padding: "0",
    }} onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="anim-fade-up" style={{
        background: "white", width: "100%", maxWidth,
        borderRadius: "16px 16px 0 0",
        maxHeight: "92vh", overflowY: "auto",
        boxShadow: "0 -8px 48px rgba(0,0,0,0.25)",
      }}>
        {children}
      </div>
    </div>
  );
}

function ConfirmModal({ title, message, confirmLabel = "Confirm", danger, onConfirm, onCancel }) {
  return (
    <Modal onClose={onCancel} maxWidth={400}>
      <div style={{ padding: "28px 24px 24px" }}>
        <div style={{ textAlign: "center", marginBottom: 16 }}>
          <div style={{ fontSize: 32, marginBottom: 10 }}>{danger ? "⚠️" : "?"}</div>
          <div style={{ fontSize: 17, fontFamily: "Georgia, serif", color: C.charcoal, marginBottom: 8 }}>{title}</div>
          <div style={{ fontSize: 13, color: "#777", lineHeight: 1.6 }}>{message}</div>
        </div>
        <div style={{ display: "flex", gap: 10, marginTop: 24 }}>
          <button onClick={onCancel} className="btn-transition" style={{ flex: 1, padding: "13px", background: "white", border: `1px solid ${C.ivoryDark}`, borderRadius: 10, cursor: "pointer", fontSize: 13, color: C.charcoal }}>Cancel</button>
          <button onClick={onConfirm} className="btn-transition" style={{ flex: 1, padding: "13px", background: danger ? C.danger : C.goldDark, border: "none", borderRadius: 10, cursor: "pointer", fontSize: 13, color: "white", fontWeight: "bold" }}>{confirmLabel}</button>
        </div>
      </div>
    </Modal>
  );
}

// ─────────────────────────────────────────────────────────────
// THREE-DOT DROPDOWN MENU — universal, portal-based
// Always opens directly below the trigger button on all devices.
// ─────────────────────────────────────────────────────────────
function ThreeDotMenu({ items }) {
  const [open, setOpen]     = useState(false);
  const [coords, setCoords] = useState({ top: 0, left: 0, openUp: false });
  const btnRef  = useRef(null);
  const dropRef = useRef(null);

  // Close on outside click/tap AND on any scroll (menu is fixed, can't track button while scrolling)
  useEffect(() => {
    if (!open) return;
    const close = e => {
      if (
        dropRef.current && !dropRef.current.contains(e.target) &&
        btnRef.current  && !btnRef.current.contains(e.target)
      ) setOpen(false);
    };
    const closeOnScroll = () => setOpen(false);
    document.addEventListener("mousedown",  close,         true);
    document.addEventListener("touchstart", close,         true);
    window .addEventListener("scroll",      closeOnScroll, true); // capture catches inner-scroll too
    window .addEventListener("resize",      closeOnScroll);
    return () => {
      document.removeEventListener("mousedown",  close,         true);
      document.removeEventListener("touchstart", close,         true);
      window .removeEventListener("scroll",      closeOnScroll, true);
      window .removeEventListener("resize",      closeOnScroll);
    };
  }, [open]);

  const toggle = e => {
    e.stopPropagation();
    if (!btnRef.current) return;
    const rect     = btnRef.current.getBoundingClientRect();
    const dropW    = 178;
    const dropH    = items.length * 46 + 8; // approx height per item
    const gap      = 4;
    const vw       = window.innerWidth;
    const vh       = window.innerHeight;

    // Horizontal: prefer right-edge of button; clamp so it never clips screen edge
    let left = rect.right - dropW;
    if (left < 8)          left = Math.min(rect.left, vw - dropW - 8);
    if (left + dropW > vw - 8) left = vw - dropW - 8;
    left = Math.max(8, left);

    // Vertical: open downward unless there isn't enough room below
    const openUp = vh - rect.bottom < dropH + gap + 16;
    const top    = openUp ? rect.top - dropH - gap : rect.bottom + gap;

    setCoords({ top, left, openUp });
    setOpen(v => !v);
  };

  return (
    <>
      <button
        ref={btnRef}
        onClick={toggle}
        aria-label="Options"
        className="btn-transition"
        style={{
          background: open ? C.bg : "none",
          border: `1px solid ${open ? C.ivoryDark : "transparent"}`,
          borderRadius: 7,
          cursor: "pointer",
          color: "#666",
          fontSize: 18,
          lineHeight: 1,
          padding: "4px 9px",
          fontWeight: "bold",
          letterSpacing: 2,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          minWidth: 34,
          minHeight: 34,
          transition: "background 0.15s, border-color 0.15s",
          flexShrink: 0,
        }}
      >
        ···
      </button>

      {open && (
        <div
          ref={dropRef}
          className="anim-fade"
          style={{
            position: "fixed",
            top: coords.top,
            left: coords.left,
            zIndex: 99999,
            background: "white",
            border: `1px solid ${C.ivoryDark}`,
            borderRadius: 10,
            boxShadow: "0 8px 32px rgba(0,0,0,0.18), 0 2px 8px rgba(0,0,0,0.10)",
            minWidth: 178,
            overflow: "hidden",
          }}
        >
          {items.map((item, idx) => (
            <button
              key={idx}
              onClick={e => { e.stopPropagation(); setOpen(false); item.onClick(); }}
              style={{
                display: "flex", alignItems: "center", gap: 10,
                width: "100%", padding: "12px 16px",
                background: "none", border: "none",
                borderBottom: idx < items.length - 1 ? `1px solid ${C.ivory}` : "none",
                cursor: "pointer", fontSize: 13,
                color: item.danger ? C.danger : C.charcoal,
                textAlign: "left", fontFamily: "Georgia, serif",
              }}
              onMouseEnter={e => e.currentTarget.style.background = item.danger ? `${C.danger}0D` : C.bg}
              onMouseLeave={e => e.currentTarget.style.background = "none"}
            >
              <span style={{ fontSize: 15 }}>{item.icon}</span>
              {item.label}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

// ─────────────────────────────────────────────────────────────
// SPLASH SCREEN
// ─────────────────────────────────────────────────────────────
function SplashScreen({ onEnter }) {
  const [visible, setVisible] = useState(false);
  const [fadeOut, setFadeOut] = useState(false);
  useEffect(() => {
    setTimeout(() => setVisible(true), 100);
    setTimeout(() => { setFadeOut(true); setTimeout(onEnter, 500); }, 1400);
  }, []);
  return (
    <div style={{
      position: "fixed", inset: 0, background: C.charcoal,
      display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center",
      zIndex: 9999, opacity: fadeOut ? 0 : 1, transition: "opacity 0.5s ease",
    }}>
      <div style={{
        opacity: visible ? 1 : 0, transform: visible ? "translateY(0)" : "translateY(28px)",
        transition: "all 1s ease", display: "flex", flexDirection: "column", alignItems: "center", gap: 20,
      }}>
        <PCBLogo size={220} darkBg />
        <div style={{ width: 48, height: 1, background: C.gold, opacity: 0.4 }} />
        <div style={{ color: C.ivoryDark, letterSpacing: "5px", fontSize: 9, opacity: 0.55, textTransform: "uppercase" }}>
          Broker Management Portal
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────
// LOGIN SCREEN
// ─────────────────────────────────────────────────────────────
// Looks up the signed-in person's name and role in the team list.
async function loadProfile(email) {
  const { data } = await supabase.from("workers").select("name,email,role").ilike("email", email).limit(1);
  const w = data && data[0];
  return w ? { name: w.name, email: w.email, role: w.role } : null;
}

const authInputStyle = {
  width: "100%", padding: "14px 16px", background: "#2a2a2a",
  border: `1px solid ${C.goldDark}44`, borderRadius: 10, color: C.ivory, fontSize: 14, outline: "none",
  boxSizing: "border-box", maxWidth: "100%",
};
const authLabelStyle = { color: `${C.gold}99`, fontSize: 10, letterSpacing: 2, marginBottom: 7 };
const authBtnStyle = loading => ({
  width: "100%", marginTop: 22, padding: "15px", background: C.goldDark, color: C.charcoal,
  border: "none", borderRadius: 10, fontSize: 13, letterSpacing: "3px", cursor: "pointer",
  fontWeight: "bold", opacity: loading ? 0.7 : 1,
});
const authLinkStyle = {
  background: "none", border: "none", color: `${C.gold}99`, fontSize: 11, letterSpacing: 1,
  cursor: "pointer", textDecoration: "underline", padding: 0, fontFamily: "inherit",
};

function AuthShell({ children }) {
  return (
    <div style={{
      minHeight: "100vh", background: C.charcoal,
      display: "flex", alignItems: "center", justifyContent: "center",
      padding: "20px", fontFamily: "Georgia, serif",
    }}>
      <div className="anim-fade-up" style={{
        background: "#222", borderRadius: 16, padding: "40px 32px",
        width: "100%", maxWidth: 400,
        boxShadow: "0 0 80px rgba(0,0,0,0.6)",
        border: `1px solid ${C.goldDark}33`,
      }}>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 12, marginBottom: 36 }}>
          <PCBLogo size={180} darkBg />
          <div style={{ color: C.gold, letterSpacing: "5px", fontSize: 9, opacity: 0.7 }}>PRIVATE PORTAL ACCESS</div>
        </div>
        {children}
        <div style={{ textAlign: "center", marginTop: 20, color: C.gold, opacity: 0.25, fontSize: 9, letterSpacing: 2 }}>
          SECURED · ENCRYPTED · PRIVATE
        </div>
      </div>
    </div>
  );
}

function deviceKey(email) { return "pcb_device_" + (email || "").trim().toLowerCase(); }
function getDeviceToken(email) { try { return window.localStorage.getItem(deviceKey(email)) || ""; } catch (e) { return ""; } }
function saveDeviceToken(email, token) { try { window.localStorage.setItem(deviceKey(email), token); } catch (e) { /* ignore */ } }

function LoginScreen({ onLogin }) {
  const [mode, setMode]         = useState("login"); // login | code | forgot | forgot_sent
  const [email, setEmail]       = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode]         = useState("");
  const [showPass, setShowPass] = useState(false);
  const [error, setError]       = useState("");
  const [info, setInfo]         = useState("");
  const [loading, setLoading]   = useState(false);

  const post = async (url, payload) => {
    const res = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    });
    const out = await res.json().catch(() => ({}));
    return { res, out };
  };
  const cleanEmail = () => email.trim().toLowerCase();
  const lockedMsg = out => `Too many failed attempts. This account is locked for ${out.minutes || 15} minutes.`;

  const completeSession = async out => {
    if (out.device_token) saveDeviceToken(cleanEmail(), out.device_token);
    const { data: sess, error: sessErr } = await supabase.auth.setSession({
      access_token: out.access_token, refresh_token: out.refresh_token,
    });
    if (sessErr || !sess?.user) { setError("Could not sign in right now. Please try again."); setLoading(false); return; }
    const profile = await loadProfile(sess.user.email);
    if (!profile) {
      await supabase.auth.signOut();
      setError("This account does not have access. Please contact your manager.");
      setLoading(false); return;
    }
    onLogin(profile);
  };

  const submitPassword = async () => {
    if (!email || !password) { setError("Please enter your email and password."); return; }
    setLoading(true); setError(""); setInfo("");
    try {
      const { res, out } = await post(LOGIN_GATEWAY_URL, { email: cleanEmail(), password, device: getDeviceToken(cleanEmail()) });
      if (res.status === 429) {
        setError(out.error === "too_many_codes" ? "Too many codes were requested. Please wait a while and try again." : lockedMsg(out));
        setLoading(false); return;
      }
      if (out.step === "code") {
        setMode("code"); setCode(""); setPassword("");
        setInfo(`We emailed a 6-digit code to ${cleanEmail()}. It expires in 10 minutes.` + (out.remember ? " This device will be remembered, so you will not need a code here again for 90 days." : ""));
        setLoading(false); return;
      }
      if (res.status === 502) {
        setError("We could not send your sign-in code. Please try again, or contact your manager.");
        setLoading(false); return;
      }
      if (!res.ok || !out.access_token) {
        if (res.status === 401) {
          setError(out.attemptsLeft != null
            ? `Invalid credentials. ${out.attemptsLeft} ${out.attemptsLeft === 1 ? "attempt" : "attempts"} left before a 15 minute lock.`
            : "Invalid credentials. Please try again.");
        } else {
          setError("Could not sign in right now. Please try again in a moment.");
        }
        setLoading(false); return;
      }
      await completeSession(out);
    } catch (e) {
      setError("Could not sign in. Please check your connection and try again.");
      setLoading(false);
    }
  };

  const submitCode = async () => {
    if (code.trim().length < 6) { setError("Please enter the 6-digit code."); return; }
    setLoading(true); setError("");
    try {
      const { res, out } = await post(LOGIN_GATEWAY_URL, { email: cleanEmail(), code: code.trim() });
      if (res.status === 429) { setError(lockedMsg(out)); setLoading(false); return; }
      if (res.status === 401 && out.error === "expired") {
        setMode("login"); setInfo("");
        setError("That code expired. Please sign in again to get a new one.");
        setLoading(false); return;
      }
      if (!res.ok || !out.access_token) {
        setError(res.status === 401
          ? (out.attemptsLeft != null
              ? `That code is not correct. ${out.attemptsLeft} ${out.attemptsLeft === 1 ? "try" : "tries"} left.`
              : "That code is not correct.")
          : "Could not sign in right now. Please try again in a moment.");
        setLoading(false); return;
      }
      await completeSession(out);
    } catch (e) {
      setError("Could not sign in. Please check your connection and try again.");
      setLoading(false);
    }
  };

  const submitForgot = async () => {
    if (!email.trim()) { setError("Please enter your email address."); return; }
    setLoading(true); setError("");
    try { await post(ACCOUNT_URL, { action: "request", email: cleanEmail() }); } catch (e) { /* same answer either way */ }
    setLoading(false); setMode("forgot_sent");
  };

  const backToLogin = () => { setMode("login"); setError(""); setInfo(""); setCode(""); };

  if (mode === "code") return (
    <AuthShell>
      <div style={{ color: C.ivory, fontSize: 13, lineHeight: 1.5, marginBottom: 18 }}>{info}</div>
      <div style={authLabelStyle}>6-DIGIT CODE</div>
      <input type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6} autoFocus
        placeholder="------" value={code}
        onChange={e => setCode(e.target.value.replace(/\D/g, ""))}
        onKeyDown={e => e.key === "Enter" && submitCode()}
        style={{ ...authInputStyle, fontSize: 24, letterSpacing: 10, textAlign: "center" }} />
      {error && <div style={{ color: "#e07070", fontSize: 12, marginTop: 10 }}>{error}</div>}
      <button onClick={submitCode} disabled={loading} className="btn-transition" style={authBtnStyle(loading)}>
        {loading ? "VERIFYING…" : "VERIFY & SIGN IN"}
      </button>
      <div style={{ textAlign: "center", marginTop: 16 }}>
        <button type="button" onClick={backToLogin} style={authLinkStyle}>Back to sign in</button>
      </div>
    </AuthShell>
  );

  if (mode === "forgot") return (
    <AuthShell>
      <div style={{ color: C.ivory, fontSize: 13, lineHeight: 1.5, marginBottom: 18 }}>
        Enter your email address and we will send you a link to choose a new password.
      </div>
      <div style={authLabelStyle}>EMAIL ADDRESS</div>
      <input type="email" placeholder="Enter your email" value={email}
        onChange={e => setEmail(e.target.value)}
        onKeyDown={e => e.key === "Enter" && submitForgot()}
        style={authInputStyle} />
      {error && <div style={{ color: "#e07070", fontSize: 12, marginTop: 10 }}>{error}</div>}
      <button onClick={submitForgot} disabled={loading} className="btn-transition" style={authBtnStyle(loading)}>
        {loading ? "SENDING…" : "SEND RESET LINK"}
      </button>
      <div style={{ textAlign: "center", marginTop: 16 }}>
        <button type="button" onClick={backToLogin} style={authLinkStyle}>Back to sign in</button>
      </div>
    </AuthShell>
  );

  if (mode === "forgot_sent") return (
    <AuthShell>
      <div style={{ color: C.ivory, fontSize: 13, lineHeight: 1.6 }}>
        If that email belongs to a team member, a reset link is on its way from PCB Group. Check your inbox
        (and your spam folder). The link works once and expires in 30 minutes.
      </div>
      <button onClick={backToLogin} className="btn-transition" style={authBtnStyle(false)}>BACK TO SIGN IN</button>
    </AuthShell>
  );

  return (
    <AuthShell>
      <div style={{ marginBottom: 14 }}>
        <div style={authLabelStyle}>EMAIL ADDRESS</div>
        <input type="email" placeholder="Enter your email" value={email}
          onChange={e => setEmail(e.target.value)}
          onKeyDown={e => e.key === "Enter" && submitPassword()}
          style={authInputStyle} />
      </div>
      <div>
        <div style={authLabelStyle}>PASSWORD</div>
        <div style={{ position: "relative" }}>
          <input type={showPass ? "text" : "password"} placeholder="Enter your password" value={password}
            onChange={e => setPassword(e.target.value)}
            onKeyDown={e => e.key === "Enter" && submitPassword()}
            style={{ ...authInputStyle, padding: "14px 48px 14px 16px" }} />
          <button type="button" onClick={() => setShowPass(v => !v)}
            style={{ position: "absolute", right: 14, top: "50%", transform: "translateY(-50%)", background: "none", border: "none", cursor: "pointer", color: `${C.gold}88`, padding: 0, display: "flex", alignItems: "center" }}>
            <EyeIcon open={showPass} />
          </button>
        </div>
      </div>
      {error && <div style={{ color: "#e07070", fontSize: 12, marginTop: 10 }}>{error}</div>}
      <button onClick={submitPassword} disabled={loading} className="btn-transition" style={authBtnStyle(loading)}>
        {loading ? "AUTHENTICATING…" : "SIGN IN"}
      </button>
      <div style={{ textAlign: "center", marginTop: 16 }}>
        <button type="button" onClick={() => { setMode("forgot"); setError(""); }} style={authLinkStyle}>Forgot password?</button>
      </div>
    </AuthShell>
  );
}

function ResetPasswordScreen({ token, onDone }) {
  const [pw, setPw]           = useState("");
  const [pw2, setPw2]         = useState("");
  const [showPass, setShow]   = useState(false);
  const [error, setError]     = useState("");
  const [loading, setLoading] = useState(false);
  const [done, setDone]       = useState(false);

  const submit = async () => {
    if (pw.length < 8) { setError("Password must be at least 8 characters."); return; }
    if (pw !== pw2)    { setError("The two passwords do not match."); return; }
    setLoading(true); setError("");
    try {
      const res = await fetch(ACCOUNT_URL, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "confirm", token, password: pw }),
      });
      const out = await res.json().catch(() => ({}));
      if (res.ok && out.ok) { setDone(true); setLoading(false); return; }
      if (out.error === "weak") setError("That password is too easy to guess. Please choose a stronger one (8 or more characters).");
      else if (out.error === "invalid") setError("This reset link has expired or was already used. Please request a new one.");
      else setError("Could not reset the password right now. Please try again.");
    } catch (e) {
      setError("Could not reach the server. Please check your connection and try again.");
    }
    setLoading(false);
  };

  if (done) return (
    <AuthShell>
      <div style={{ color: C.ivory, fontSize: 13, lineHeight: 1.6 }}>Your password was updated. You can now sign in with it.</div>
      <button onClick={onDone} className="btn-transition" style={authBtnStyle(false)}>GO TO SIGN IN</button>
    </AuthShell>
  );

  return (
    <AuthShell>
      <div style={{ color: C.ivory, fontSize: 13, lineHeight: 1.5, marginBottom: 18 }}>Choose a new password (at least 8 characters).</div>
      <div style={{ marginBottom: 14 }}>
        <div style={authLabelStyle}>NEW PASSWORD</div>
        <div style={{ position: "relative" }}>
          <input type={showPass ? "text" : "password"} value={pw} onChange={e => setPw(e.target.value)}
            style={{ ...authInputStyle, padding: "14px 48px 14px 16px" }} />
          <button type="button" onClick={() => setShow(v => !v)}
            style={{ position: "absolute", right: 14, top: "50%", transform: "translateY(-50%)", background: "none", border: "none", cursor: "pointer", color: `${C.gold}88`, padding: 0, display: "flex", alignItems: "center" }}>
            <EyeIcon open={showPass} />
          </button>
        </div>
      </div>
      <div>
        <div style={authLabelStyle}>CONFIRM NEW PASSWORD</div>
        <input type={showPass ? "text" : "password"} value={pw2} onChange={e => setPw2(e.target.value)}
          onKeyDown={e => e.key === "Enter" && submit()} style={authInputStyle} />
      </div>
      {error && <div style={{ color: "#e07070", fontSize: 12, marginTop: 10 }}>{error}</div>}
      <button onClick={submit} disabled={loading} className="btn-transition" style={authBtnStyle(loading)}>
        {loading ? "SAVING…" : "SET NEW PASSWORD"}
      </button>
    </AuthShell>
  );
}

// ─────────────────────────────────────────────────────────────
// HEADER
// ─────────────────────────────────────────────────────────────
function Header({ user, onLogout, onHome, onMenuToggle, sidebarOpen }) {
  return (
    <header style={{
      background: C.charcoal, borderBottom: `1px solid ${C.goldDark}22`,
      padding: "env(safe-area-inset-top, 0px) 16px 0 12px", boxSizing: "border-box",
      display: "flex", alignItems: "center", justifyContent: "space-between",
      height: "calc(58px + env(safe-area-inset-top, 0px))", position: "sticky", top: 0, zIndex: 200,
    }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <button onClick={onMenuToggle} className="btn-transition" style={{
          background: "none", border: "none", cursor: "pointer",
          color: C.gold, padding: "8px 6px", borderRadius: 8,
          display: "flex", flexDirection: "column", gap: 4,
        }}>
          <div style={{ width: 20, height: 2, background: sidebarOpen ? C.gold : `${C.gold}99`, transition: "all 0.2s", transform: sidebarOpen ? "rotate(45deg) translate(4px,4px)" : "none" }}/>
          <div style={{ width: 20, height: 2, background: C.gold, transition: "all 0.2s", opacity: sidebarOpen ? 0 : 1 }}/>
          <div style={{ width: 20, height: 2, background: sidebarOpen ? C.gold : `${C.gold}99`, transition: "all 0.2s", transform: sidebarOpen ? "rotate(-45deg) translate(4px,-4px)" : "none" }}/>
        </button>
        <div style={{ cursor: "pointer" }} onClick={onHome}>
          <PCBLogo size={96} darkBg />
        </div>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <span style={{ color: C.gold, fontSize: 10, letterSpacing: 2, opacity: 0.75 }} className="hide-mobile">
          {user.name.toUpperCase()}
        </span>
        {user.role === "manager" && (
          <span style={{ color: C.goldDark, fontSize: 9, letterSpacing: 1, background: `${C.goldDark}22`, padding: "3px 8px", borderRadius: 10 }} className="hide-mobile">
            MANAGER
          </span>
        )}
        <button onClick={onLogout} className="btn-transition" style={{
          background: "transparent", border: `1px solid ${C.goldDark}55`,
          color: C.gold, padding: "7px 14px", borderRadius: 8,
          cursor: "pointer", fontSize: 10, letterSpacing: 1.5,
        }}>LOGOUT</button>
      </div>
    </header>
  );
}

// ─────────────────────────────────────────────────────────────
// SIDEBAR
// ─────────────────────────────────────────────────────────────
function Sidebar({ activeNav, onNavigate, isOpen, onClose, userRole }) {
  const mainLinks = userRole === "associate_broker"
    ? [
        { id: "search", label: "Lenders", icon: "⊞" },
      ]
    : [
        { id: "dashboard",  label: "Dashboard", icon: "◈" },
        { id: "clients",    label: "Contacts",  icon: "👤" },
        { id: "orgs",       label: "Orgs",      icon: "🏢" },
        { id: "deals",      label: "Deals",     icon: "🤝" },
        { id: "search",     label: "Lenders",   icon: "⊞" },
        ...(userRole === "manager" ? [
          { id: "workers",  label: "Workers",   icon: "📊" },
          { id: "settings", label: "Settings",  icon: "⚙" },
        ] : []),
      ];

  return (
    <>
      {isOpen && (
        <div onClick={onClose} style={{
          position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)",
          zIndex: 150, backdropFilter: "blur(2px)",
        }} className="anim-fade" />
      )}
      <nav style={{
        width: 220, background: "#111",
        borderRight: `1px solid ${C.goldDark}1A`,
        position: "fixed", top: "calc(58px + env(safe-area-inset-top, 0px))", bottom: 0, left: 0,
        zIndex: 160,
        transform: isOpen ? "translateX(0)" : "translateX(-100%)",
        transition: "transform 0.28s cubic-bezier(.4,0,.2,1)",
        overflowY: "auto",
        paddingTop: 16,
      }}>
        {mainLinks.map(l => (
          <div key={l.id} onClick={() => { onNavigate(l.id); onClose(); }} style={{
            padding: "13px 24px", cursor: "pointer",
            display: "flex", alignItems: "center", gap: 12,
            background: activeNav === l.id ? `${C.goldDark}1A` : "transparent",
            borderLeft: activeNav === l.id ? `3px solid ${C.gold}` : "3px solid transparent",
            color: activeNav === l.id ? C.gold : "#777",
            transition: "all 0.15s", fontSize: 13, letterSpacing: 0.5,
          }}>
            <span style={{ fontSize: 15, width: 20, textAlign: "center" }}>{l.icon}</span>
            <span>{l.label}</span>
          </div>
        ))}
        <div style={{ height: 1, background: `${C.goldDark}22`, margin: "12px 24px" }} />
        <div style={{ padding: "8px 24px", color: "#444", fontSize: 9, letterSpacing: 3 }}>SYSTEM</div>
        <div style={{ padding: "10px 24px", color: "#555", fontSize: 12, letterSpacing: 0.5 }}>
          v2.0 PCB Portal
        </div>
      </nav>
    </>
  );
}

// BottomNav removed — navigation is sidebar-only

// ─────────────────────────────────────────────────────────────
// FORM FIELDS
// ─────────────────────────────────────────────────────────────
const fieldLabel = { color: "#888", fontSize: 10, letterSpacing: 2, marginBottom: 6 };

// Google Places Address Autocomplete Field
function AddressField({ label = "Address", value, onChange, span2 }) {
  const [inputVal, setInputVal]         = useState(value || "");
  const [suggestions, setSuggestions]   = useState([]);
  const [open, setOpen]                 = useState(false);
  const [status, setStatus]             = useState("idle"); // idle | ok | error
  const [errMsg, setErrMsg]             = useState("");
  const timerRef = useRef(null);
  const boxRef   = useRef(null);
  const tokenRef = useRef(crypto.randomUUID());

  // Keep local state in sync if parent resets form
  useEffect(() => { setInputVal(value || ""); }, [value]);

  // Close the suggestion list when tapping elsewhere
  useEffect(() => {
    const h = e => { if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", h);
    document.addEventListener("touchstart", h);
    return () => { document.removeEventListener("mousedown", h); document.removeEventListener("touchstart", h); };
  }, []);

  const search = text => {
    clearTimeout(timerRef.current);
    if (!GOOGLE_API_KEY) {
      setStatus("error"); setErrMsg("The Google Maps key has not been pasted into the app file yet."); return;
    }
    if (text.trim().length < 3) { setSuggestions([]); return; }
    timerRef.current = setTimeout(async () => {
      try {
        const res = await fetch("https://places.googleapis.com/v1/places:autocomplete", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Goog-Api-Key": GOOGLE_API_KEY },
          body: JSON.stringify({
            input: text,
            sessionToken: tokenRef.current,
            includedRegionCodes: ["us"],
            includedPrimaryTypes: ["street_address", "route", "premise", "subpremise"],
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setStatus("error");
          setErrMsg(data?.error?.message || ("Google returned an error (" + res.status + ")"));
          setSuggestions([]);
          return;
        }
        const list = (data.suggestions || []).map(x => x.placePrediction?.text?.text).filter(Boolean).slice(0, 5);
        setStatus("ok"); setErrMsg("");
        setSuggestions(list); setOpen(list.length > 0);
      } catch (e) {
        setStatus("error"); setErrMsg("Could not reach Google Maps."); setSuggestions([]);
      }
    }, 250);
  };

  const handleChange = e => {
    setInputVal(e.target.value);
    onChange(e.target.value); // persist every keystroke so manual entry always saves
    search(e.target.value);
  };

  const pick = addr => {
    setInputVal(addr); onChange(addr);
    setSuggestions([]); setOpen(false);
    tokenRef.current = crypto.randomUUID(); // a new search session starts after a pick
  };

  const handleBlur = () => {
    if (inputVal.trim()) onChange(inputVal.trim());
  };

  return (
    <div style={span2 ? { gridColumn: "1/-1" } : {}} ref={boxRef}>
      <div style={fieldLabel}>
        {label.toUpperCase()}
        {status === "ok"
          ? <span style={{ color: "#2d7a4f", marginLeft: 6, fontSize: 9 }}>📍 Google Maps</span>
          : <span style={{ color: "#bbb", marginLeft: 6, fontSize: 9 }}>📍 Address</span>}
      </div>
      <div style={{ position: "relative" }}>
        <input
          type="text"
          value={inputVal}
          placeholder="Start typing an address…"
          autoComplete="off"
          onChange={handleChange}
          onBlur={handleBlur}
          onFocus={() => { if (suggestions.length) setOpen(true); }}
          style={{ ...inputStyle, paddingLeft: 38 }}
        />
        <span style={{
          position: "absolute", left: 13, top: "50%",
          transform: "translateY(-50%)", fontSize: 15, pointerEvents: "none",
        }}>📍</span>
        {open && suggestions.length > 0 && (
          <div style={{
            position: "absolute", left: 0, right: 0, top: "calc(100% + 4px)", zIndex: 50,
            background: "#fff", border: `1px solid ${C.gold}`, borderRadius: 10,
            boxShadow: "0 8px 24px rgba(0,0,0,0.12)", overflow: "hidden",
          }}>
            {suggestions.map(sg => (
              <div key={sg}
                onMouseDown={e => { e.preventDefault(); pick(sg); }}
                style={{ padding: "12px 14px", fontSize: 14, cursor: "pointer", borderBottom: `1px solid ${C.ivory}`, color: C.charcoal }}>
                📍 {sg}
              </div>
            ))}
          </div>
        )}
      </div>
      {status === "error" && (
        <div style={{ color: C.danger, fontSize: 10, marginTop: 4, lineHeight: 1.4 }}>
          Address search is unavailable — you can still type the address. ({errMsg})
        </div>
      )}
    </div>
  );
}
const inputStyle = {
  width: "100%", padding: "13px 14px",
  background: C.bg, border: `1.5px solid ${C.ivoryDark}`,
  borderRadius: 10, color: C.charcoal, fontSize: 14,
  outline: "none", transition: "border-color 0.15s",
};

function FormField({ label, value, onChange, type = "text", step, span2, textarea, required }) {
  return (
    <div style={span2 ? { gridColumn: "1/-1" } : {}}>
      <div style={fieldLabel}>{label.toUpperCase()}{required && <span style={{ color: C.danger }}> *</span>}</div>
      {textarea ? (
        <textarea value={value} onChange={e => onChange(e.target.value)} rows={3}
          style={{ ...inputStyle, resize: "vertical" }} />
      ) : (
        <input type={type} step={step} value={value}
          onChange={e => onChange(e.target.value)} style={inputStyle} />
      )}
    </div>
  );
}

function SelectField({ label, value, onChange, options, span2 }) {
  return (
    <div style={span2 ? { gridColumn: "1/-1" } : {}}>
      <div style={fieldLabel}>{label.toUpperCase()}</div>
      <select value={value} onChange={e => onChange(e.target.value)}
        style={{ ...inputStyle, cursor: "pointer", appearance: "none", backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='8' viewBox='0 0 12 8'%3E%3Cpath d='M1 1l5 5 5-5' stroke='%23888' stroke-width='1.5' fill='none'/%3E%3C/svg%3E")`, backgroundRepeat: "no-repeat", backgroundPosition: "right 14px center" }}>
        {options.map(o => (
          <option key={typeof o === "string" ? o : o.id} value={typeof o === "string" ? o : o.id}>
            {typeof o === "string" ? o : o.label}
          </option>
        ))}
      </select>
    </div>
  );
}

function FileField({ label, fileName, onChange, span2 }) {
  const ref = useRef();
  const [confirmDelete, setConfirmDelete] = useState(false);
  return (
    <div style={span2 ? { gridColumn: "1/-1" } : {}}>
      <div style={fieldLabel}>{label.toUpperCase()}</div>
      <div style={{
        border: `1.5px dashed ${C.ivoryDark}`, borderRadius: 10,
        padding: "12px 14px", background: C.bg,
        display: "flex", alignItems: "center", gap: 10, cursor: "pointer",
      }} onClick={() => ref.current?.click()}>
        <span style={{ fontSize: 18 }}>📎</span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 12, color: fileName ? C.goldDark : "#bbb", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {fileName || "Tap to upload file"}
          </div>
          {fileName && <div style={{ fontSize: 10, color: "#aaa", marginTop: 2 }}>Tap to replace</div>}
        </div>
        {fileName && (
          <button onClick={e => { e.stopPropagation(); setConfirmDelete(true); }} style={{ background: "none", border: "none", cursor: "pointer", color: C.danger, fontSize: 16, padding: 4 }}>×</button>
        )}
        <input ref={ref} type="file" style={{ display: "none" }}
          onChange={e => { if (e.target.files?.[0]) onChange(e.target.files[0].name); }} />
      </div>
      {confirmDelete && (
        <ConfirmModal
          title="Delete File"
          message="Are you sure you want to delete this file? This action cannot be undone."
          confirmLabel="Delete"
          danger
          onConfirm={() => { onChange(""); setConfirmDelete(false); }}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </div>
  );
}

// Enhanced Terms & Conditions upload with view/download support
function TermsFileField({ label = "Terms & Conditions (PDF / Image)", fileData, fileName, onChange, span2 }) {
  const ref = useRef();
  const [viewerOpen, setViewerOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef();
  const isPdf = fileName && fileName.toLowerCase().endsWith(".pdf");

  // Close menu on outside click, on scroll, or on resize/orientation-change —
  // since the menu is position:fixed, it won't track the button as the page
  // scrolls, so we close it rather than let it drift away from the button.
  useEffect(() => {
    if (!menuOpen) return;
    const close = () => setMenuOpen(false);
    const handler = e => { if (menuRef.current && !menuRef.current.contains(e.target)) close(); };
    document.addEventListener("mousedown", handler);
    window.addEventListener("scroll", close, true); // capture: also catches scroll inside the modal's own scroll container
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", handler);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [menuOpen]);

  const handleFile = e => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = ev => onChange({ name: file.name, data: ev.target.result, type: file.type });
    reader.readAsDataURL(file);
  };

  const handleDownload = e => {
    e.stopPropagation();
    if (!fileData) return;
    const a = document.createElement("a");
    a.href = fileData;
    a.download = fileName || "document";
    a.click();
  };

  return (
    <div style={span2 ? { gridColumn: "1/-1" } : {}}>
      <div style={fieldLabel}>{label.toUpperCase()}</div>

      {/* Upload zone */}
      <div style={{
        border: `1.5px dashed ${fileName ? C.goldDark : C.ivoryDark}`, borderRadius: 10,
        padding: "12px 14px", background: fileName ? `${C.goldDark}08` : C.bg,
        display: "flex", alignItems: "center", gap: 10, cursor: "pointer",
        transition: "all 0.2s",
      }} onClick={() => !fileName && ref.current?.click()}>
        <span style={{ fontSize: 18 }}>{fileName ? (isPdf ? "📄" : "🖼️") : "📎"}</span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 12, color: fileName ? C.goldDark : "#bbb", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: fileName ? "bold" : "normal" }}>
            {fileName || "Tap to upload PDF or image"}
          </div>
          {!fileName && <div style={{ fontSize: 10, color: "#bbb", marginTop: 2 }}>Supported: PDF, PNG, JPG</div>}
        </div>
        {fileName && (
          <div ref={menuRef} style={{ position: "relative", flexShrink: 0 }}>
            <button onClick={e => { e.stopPropagation(); setMenuOpen(v => !v); }}
              data-menu-btn="true"
              style={{ background: "none", border: `1px solid ${C.ivoryDark}`, borderRadius: 8, cursor: "pointer", color: "#666", fontSize: 16, padding: "4px 9px", lineHeight: 1, letterSpacing: 1 }}>
              ⋯
            </button>
            {menuOpen && (() => {
              const btn = menuRef.current?.querySelector('[data-menu-btn]');
              const rect = btn ? btn.getBoundingClientRect() : { bottom: 0, top: 0, right: 0 };
              const MENU_HEIGHT = 96;  // approx height of the 2-item menu including divider
              const MENU_WIDTH  = 140;
              // position:fixed coordinates are already relative to the viewport —
              // getBoundingClientRect() is too, so no scrollY/scrollX offset is added.
              const openUpward = window.innerHeight - rect.bottom < MENU_HEIGHT + 12;
              const pos = openUpward
                ? { bottom: Math.max(8, window.innerHeight - rect.top + 6) }
                : { top: rect.bottom + 6 };
              const right = Math.max(8, window.innerWidth - rect.right);
              return (
                <div className="anim-fade" style={{
                  position: "fixed",
                  ...pos,
                  right,
                  zIndex: 9999,
                  background: "white", borderRadius: 10, boxShadow: "0 4px 24px rgba(0,0,0,0.18)",
                  border: `1px solid ${C.ivoryDark}`, minWidth: MENU_WIDTH, overflow: "hidden",
                }}>
                  <button onClick={e => { e.stopPropagation(); setMenuOpen(false); ref.current?.click(); }}
                    style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "11px 14px", background: "none", border: "none", cursor: "pointer", fontSize: 13, color: C.charcoal, textAlign: "left", fontFamily: "Georgia, serif" }}>
                    🔄 Replace
                  </button>
                  <div style={{ height: 1, background: C.ivory }} />
                  <button onClick={e => { e.stopPropagation(); setMenuOpen(false); setConfirmDelete(true); }}
                    style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "11px 14px", background: "none", border: "none", cursor: "pointer", fontSize: 13, color: C.danger, textAlign: "left", fontFamily: "Georgia, serif" }}>
                    🗑 Delete
                  </button>
                </div>
              );
            })()}
          </div>
        )}
        <input ref={ref} type="file" accept=".pdf,.png,.jpg,.jpeg,.gif,.webp" style={{ display: "none" }} onChange={handleFile} />
      </div>

      {/* View / Download actions — only shown when file is uploaded */}
      {fileName && fileData && (
        <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
          <button onClick={() => setViewerOpen(true)} className="btn-transition" style={{
            flex: 1, padding: "9px 14px",
            background: C.charcoal, color: C.gold,
            border: "none", borderRadius: 8,
            cursor: "pointer", fontSize: 11, letterSpacing: 1,
            display: "flex", alignItems: "center", justifyContent: "center", gap: 6,
          }}>
            <span style={{ fontSize: 13 }}>{isPdf ? "📄" : "🖼️"}</span>
            View {isPdf ? "PDF" : "Document"}
          </button>
        </div>
      )}

      {/* Viewer Modal */}
      {viewerOpen && fileData && (
        <div className="anim-fade" style={{
          position: "fixed", inset: 0, zIndex: 3000,
          background: "rgba(0,0,0,0.82)", backdropFilter: "blur(4px)",
          display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center",
          padding: 16,
        }} onClick={e => e.target === e.currentTarget && setViewerOpen(false)}>
          <div className="anim-fade-up" style={{
            background: "#111", borderRadius: 14, overflow: "hidden",
            width: "100%", maxWidth: 820,
            maxHeight: "90vh", display: "flex", flexDirection: "column",
            boxShadow: "0 24px 80px rgba(0,0,0,0.6)",
            border: `1px solid ${C.goldDark}33`,
          }}>
            {/* Viewer header */}
            <div style={{
              display: "flex", alignItems: "center", justifyContent: "space-between",
              padding: "14px 20px",
              borderBottom: `1px solid ${C.goldDark}22`,
              background: "#1a1a1a",
            }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <span style={{ fontSize: 16 }}>{isPdf ? "📄" : "🖼️"}</span>
                <span style={{ color: C.gold, fontSize: 13, fontFamily: "Georgia, serif", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 300 }}>{fileName}</span>
              </div>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <button onClick={handleDownload} className="btn-transition" style={{
                  padding: "7px 14px", background: `${C.goldDark}22`, color: C.gold,
                  border: `1px solid ${C.goldDark}44`, borderRadius: 8,
                  cursor: "pointer", fontSize: 11, letterSpacing: 1,
                  display: "flex", alignItems: "center", gap: 5,
                }}>
                  <span>⬇</span> Download
                </button>
                <button onClick={() => setViewerOpen(false)} style={{
                  background: "none", border: "none", cursor: "pointer",
                  color: "#888", fontSize: 22, lineHeight: 1, padding: "2px 6px",
                }}>×</button>
              </div>
            </div>
            {/* Viewer body */}
            <div style={{ flex: 1, overflow: "auto", display: "flex", alignItems: "flex-start", justifyContent: "center", padding: 16, minHeight: 0 }}>
              {isPdf ? (
                <iframe
                  src={fileData}
                  title={fileName}
                  style={{ width: "100%", height: "72vh", border: "none", borderRadius: 8, background: "white" }}
                />
              ) : (
                <img src={fileData} alt={fileName} style={{ maxWidth: "100%", maxHeight: "72vh", borderRadius: 8, objectFit: "contain", boxShadow: "0 4px 24px rgba(0,0,0,0.4)" }} />
              )}
            </div>
          </div>
        </div>
      )}
      {confirmDelete && (
        <ConfirmModal
          title="Delete File"
          message="Are you sure you want to delete this file? This action cannot be undone."
          confirmLabel="Delete"
          danger
          onConfirm={() => { onChange(null); setConfirmDelete(false); }}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────
// DEAL PIPELINE VISUAL
// ─────────────────────────────────────────────────────────────
function DealPipeline({ currentStage }) {
  const stages = DEAL_STAGES.filter(s => s.id !== "cancelled");
  const currentIdx = stages.findIndex(s => s.id === currentStage);
  const isCancelled = currentStage === "cancelled";

  return (
    <div style={{ overflowX: "auto", paddingBottom: 4 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 0, minWidth: "max-content" }}>
        {stages.map((s, i) => {
          const isActive = s.id === currentStage;
          const isDone   = !isCancelled && i < currentIdx;
          return (
            <div key={s.id} style={{ display: "flex", alignItems: "center" }}>
              <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 5, padding: "0 6px" }}>
                <div style={{
                  width: 28, height: 28, borderRadius: "50%",
                  background: isActive ? s.color : isDone ? C.goldDark : "#E5E7EB",
                  display: "flex", alignItems: "center", justifyContent: "center",
                  fontSize: 12, border: isActive ? `3px solid ${s.color}44` : "none",
                  transition: "all 0.3s",
                }}>
                  {isDone ? <span style={{ color: "white", fontSize: 11 }}>✓</span>
                    : <span style={{ color: isActive ? "white" : "#9CA3AF", fontSize: 11 }}>{i + 1}</span>}
                </div>
                <div style={{
                  fontSize: 8, letterSpacing: 0.5, textAlign: "center",
                  color: isActive ? s.color : isDone ? C.goldDark : "#9CA3AF",
                  maxWidth: 56, lineHeight: 1.3, fontWeight: isActive ? "bold" : "normal",
                }}>{s.label}</div>
              </div>
              {i < stages.length - 1 && (
                <div style={{ width: 20, height: 2, marginBottom: 18, background: isDone ? C.goldDark : "#E5E7EB", transition: "background 0.3s" }} />
              )}
            </div>
          );
        })}
      </div>
      {isCancelled && (
        <div style={{ textAlign: "center", marginTop: 6 }}>
          <StageBadge stageId="cancelled" />
        </div>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────
// FILE MANAGER — desktop-style, folders + files
// ─────────────────────────────────────────────────────────────
function ContactFileManager({ value, onChange }) {
  // value: { folders: [{id, name, files:[{id,name,type,size,data,uploadedAt}]}], rootFiles:[...] }
  const init = value || { folders: [], rootFiles: [] };
  const [fs, setFs]                       = useState(init);
  const [activeFolderId, setActiveFolderId] = useState(null); // null = root
  const [renamingId, setRenamingId]        = useState(null);
  const [renameVal, setRenameVal]          = useState("");
  const [newFolderMode, setNewFolderMode]  = useState(false);
  const [newFolderName, setNewFolderName]  = useState("");
  const [previewFile, setPreviewFile]      = useState(null);
  const [confirmDel, setConfirmDel]        = useState(null); // {type:'folder'|'file', id, folderId?}
  const [draggingOver, setDraggingOver]    = useState(false);
  const [menuOpenId, setMenuOpenId]        = useState(null); // id of row with open dropdown
  const [menuPos,    setMenuPos]           = useState({ top: 0, left: 0 }); // for fixed positioning
  const uploadRef                          = useRef();
  const renameRef                          = useRef();
  const menuRef                            = useRef();

  // Close dropdown menu on outside click
  useEffect(() => {
    if (!menuOpenId) return;
    const handler = e => { if (menuRef.current && !menuRef.current.contains(e.target)) setMenuOpenId(null); };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [menuOpenId]);

  // Sync up to parent whenever fs changes
  useEffect(() => { onChange(fs); }, [fs]);

  // Auto-focus rename input
  useEffect(() => { if (renamingId && renameRef.current) renameRef.current.focus(); }, [renamingId]);

  const uid = () => `${Date.now()}_${Math.random().toString(36).slice(2,7)}`;

  const activeFolder = activeFolderId ? fs.folders.find(f => f.id === activeFolderId) : null;
  const currentFiles = activeFolder ? activeFolder.files : fs.rootFiles;

  const updateFs = updater => setFs(prev => {
    const next = updater({ ...prev, folders: prev.folders.map(f => ({ ...f, files: [...f.files] })), rootFiles: [...prev.rootFiles] });
    return next;
  });

  // ── Folder ops ─────────────────────────────────────────────
  const createFolder = () => {
    const name = newFolderName.trim() || "New Folder";
    updateFs(prev => ({ ...prev, folders: [...prev.folders, { id: uid(), name, files: [] }] }));
    setNewFolderMode(false); setNewFolderName("");
  };

  const deleteFolder = id => {
    updateFs(prev => ({ ...prev, folders: prev.folders.filter(f => f.id !== id) }));
    if (activeFolderId === id) setActiveFolderId(null);
  };

  const renameFolder = (id, name) => {
    updateFs(prev => ({ ...prev, folders: prev.folders.map(f => f.id === id ? { ...f, name } : f) }));
    setRenamingId(null);
  };

  // ── File ops ───────────────────────────────────────────────
  const addFiles = files => {
    const readers = Array.from(files).map(file => new Promise(res => {
      const reader = new FileReader();
      reader.onload = ev => res({ id: uid(), name: file.name, type: file.type, size: file.size, data: ev.target.result, uploadedAt: new Date().toISOString() });
      reader.readAsDataURL(file);
    }));
    Promise.all(readers).then(newFiles => {
      updateFs(prev => {
        if (activeFolderId) {
          return { ...prev, folders: prev.folders.map(f => f.id === activeFolderId ? { ...f, files: [...f.files, ...newFiles] } : f) };
        }
        return { ...prev, rootFiles: [...prev.rootFiles, ...newFiles] };
      });
    });
  };

  const deleteFile = (fileId, folderId) => {
    updateFs(prev => {
      if (folderId) {
        return { ...prev, folders: prev.folders.map(f => f.id === folderId ? { ...f, files: f.files.filter(fi => fi.id !== fileId) } : f) };
      }
      return { ...prev, rootFiles: prev.rootFiles.filter(fi => fi.id !== fileId) };
    });
  };

  const renameFile = (fileId, folderId, name) => {
    updateFs(prev => {
      if (folderId) {
        return { ...prev, folders: prev.folders.map(f => f.id === folderId ? { ...f, files: f.files.map(fi => fi.id === fileId ? { ...fi, name } : fi) } : f) };
      }
      return { ...prev, rootFiles: prev.rootFiles.map(fi => fi.id === fileId ? { ...fi, name } : fi) };
    });
    setRenamingId(null);
  };

  // ── Drag & drop ────────────────────────────────────────────
  const handleDrop = e => {
    e.preventDefault(); setDraggingOver(false);
    if (e.dataTransfer.files?.length) addFiles(e.dataTransfer.files);
  };

  // ── Helpers ────────────────────────────────────────────────
  const fileIcon = file => {
    if (!file.type) return "📎";
    if (file.type.startsWith("image/")) return "🖼️";
    if (file.type === "application/pdf") return "📄";
    if (file.type.includes("word")) return "📝";
    if (file.type.includes("sheet") || file.type.includes("excel")) return "📊";
    if (file.type.startsWith("video/")) return "🎬";
    if (file.type.startsWith("audio/")) return "🎵";
    if (file.type.includes("zip") || file.type.includes("compress")) return "🗜️";
    return "📎";
  };

  const fmtSize = bytes => {
    if (!bytes) return "";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1048576) return `${(bytes/1024).toFixed(1)} KB`;
    return `${(bytes/1048576).toFixed(1)} MB`;
  };

  const isImage = f => f.type?.startsWith("image/");
  const isPdf   = f => f.type === "application/pdf";

  const totalCount = fs.folders.reduce((acc, f) => acc + f.files.length, 0) + fs.rootFiles.length;

  // ── Styles ─────────────────────────────────────────────────
  const S = {
    panel: {
      border: `1.5px solid ${C.ivoryDark}`,
      borderRadius: 12,
      overflow: "hidden",
      background: "#fafaf8",
      fontFamily: "Georgia, serif",
    },
    toolbar: {
      display: "flex", alignItems: "center", gap: 8,
      padding: "10px 14px",
      background: C.charcoal,
      borderBottom: `1px solid ${C.goldDark}33`,
      flexWrap: "wrap",
    },
    toolbarTitle: {
      color: C.gold, fontSize: 11, letterSpacing: 2, fontWeight: "bold", flex: 1,
    },
    toolBtn: {
      padding: "6px 12px", background: `${C.goldDark}22`, border: `1px solid ${C.goldDark}44`,
      color: C.gold, borderRadius: 7, cursor: "pointer", fontSize: 11, letterSpacing: 0.5,
      display: "flex", alignItems: "center", gap: 5, whiteSpace: "nowrap",
    },
    breadcrumb: {
      display: "flex", alignItems: "center", gap: 6,
      padding: "8px 14px", background: "#f0ede5",
      borderBottom: `1px solid ${C.ivoryDark}`,
      fontSize: 11,
    },
    crumbBtn: {
      background: "none", border: "none", cursor: "pointer", color: C.goldDark,
      fontSize: 11, fontFamily: "Georgia, serif", padding: "2px 4px", borderRadius: 4,
    },
    body: {
      minHeight: 160, padding: "12px 14px",
    },
    dropZone: {
      border: `2px dashed ${draggingOver ? C.goldDark : C.ivoryDark}`,
      borderRadius: 10, padding: "24px 16px",
      display: "flex", flexDirection: "column", alignItems: "center", gap: 8,
      background: draggingOver ? `${C.goldDark}08` : "transparent",
      transition: "all 0.18s", cursor: "pointer", marginTop: 8,
    },
    folderRow: active => ({
      display: "flex", alignItems: "center", gap: 10,
      padding: "9px 12px", borderRadius: 9,
      background: active ? `${C.goldDark}18` : "white",
      border: `1px solid ${active ? C.goldDark : C.ivoryDark}`,
      marginBottom: 6, cursor: "pointer",
      transition: "all 0.15s",
    }),
    fileRow: {
      display: "flex", alignItems: "center", gap: 10,
      padding: "8px 12px", borderRadius: 9,
      background: "white", border: `1px solid ${C.ivoryDark}`,
      marginBottom: 6, transition: "all 0.15s",
    },
    iconBtn: (color="#888") => ({
      background: "none", border: "none", cursor: "pointer",
      color, fontSize: 14, padding: "3px 5px", borderRadius: 5,
      lineHeight: 1, flexShrink: 0,
    }),
  };

  return (
    <div style={{ gridColumn: "1/-1" }}>
      <div style={{ ...fieldLabel, marginBottom: 8 }}>
        FILES & DOCUMENTS
        {totalCount > 0 && <span style={{ color: C.goldDark, marginLeft: 8 }}>({totalCount} item{totalCount !== 1 ? "s" : ""})</span>}
      </div>

      <div style={S.panel}>
        {/* Toolbar */}
        <div style={S.toolbar}>
          <span style={S.toolbarTitle}>📁 FILE MANAGER</span>
          <button className="btn-transition" style={S.toolBtn} onClick={() => { setNewFolderMode(true); setNewFolderName(""); }}>
            <span>➕</span> New Folder
          </button>
          <button className="btn-transition" style={S.toolBtn} onClick={() => uploadRef.current?.click()}>
            <span>⬆</span> Upload
          </button>
          <input ref={uploadRef} type="file" multiple accept="*/*" style={{ display: "none" }}
            onChange={e => { if (e.target.files?.length) { addFiles(e.target.files); e.target.value = ""; } }} />
        </div>

        {/* Breadcrumb */}
        <div style={S.breadcrumb}>
          <button style={S.crumbBtn} onClick={() => setActiveFolderId(null)}>🏠 Root</button>
          {activeFolder && (
            <>
              <span style={{ color: "#bbb" }}>›</span>
              <span style={{ color: C.charcoal, fontSize: 11 }}>📁 {activeFolder.name}</span>
            </>
          )}
          <span style={{ marginLeft: "auto", color: "#aaa", fontSize: 10 }}>
            {currentFiles.length} file{currentFiles.length !== 1 ? "s" : ""}
          </span>
        </div>

        {/* Body */}
        <div style={S.body}>
          {/* New folder input */}
          {newFolderMode && (
            <div style={{ display: "flex", gap: 8, marginBottom: 10, alignItems: "center" }}>
              <span style={{ fontSize: 18 }}>📁</span>
              <input
                autoFocus
                value={newFolderName}
                onChange={e => setNewFolderName(e.target.value)}
                onKeyDown={e => { if (e.key === "Enter") createFolder(); if (e.key === "Escape") setNewFolderMode(false); }}
                placeholder="Folder name…"
                style={{ ...inputStyle, flex: 1, padding: "8px 12px", fontSize: 13 }}
              />
              <button className="btn-transition" onClick={createFolder}
                style={{ padding: "8px 14px", background: C.goldDark, color: "white", border: "none", borderRadius: 8, cursor: "pointer", fontSize: 12 }}>
                Create
              </button>
              <button className="btn-transition" onClick={() => setNewFolderMode(false)}
                style={{ padding: "8px 12px", background: "white", border: `1px solid ${C.ivoryDark}`, borderRadius: 8, cursor: "pointer", fontSize: 12, color: "#888" }}>
                ✕
              </button>
            </div>
          )}

          {/* Folders (only visible at root) */}
          {!activeFolderId && fs.folders.map(folder => (
            <div key={folder.id} style={S.folderRow(false)}>
              <span style={{ fontSize: 18, flexShrink: 0 }}>📁</span>
              {renamingId === folder.id ? (
                <input
                  ref={renameRef}
                  value={renameVal}
                  onChange={e => setRenameVal(e.target.value)}
                  onKeyDown={e => { if (e.key === "Enter") renameFolder(folder.id, renameVal.trim() || folder.name); if (e.key === "Escape") setRenamingId(null); }}
                  onBlur={() => renameFolder(folder.id, renameVal.trim() || folder.name)}
                  style={{ ...inputStyle, flex: 1, padding: "5px 10px", fontSize: 13 }}
                  onClick={e => e.stopPropagation()}
                />
              ) : (
                <span onClick={() => setActiveFolderId(folder.id)}
                  style={{ flex: 1, fontSize: 13, color: C.charcoal, cursor: "pointer", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {folder.name}
                </span>
              )}
              <span style={{ fontSize: 10, color: "#aaa", whiteSpace: "nowrap", marginRight: 4 }}>
                {folder.files.length} item{folder.files.length !== 1 ? "s" : ""}
              </span>
              {renamingId !== folder.id && (
                <>
                  <button title="Open" style={S.iconBtn(C.goldDark)} onClick={() => setActiveFolderId(folder.id)}>›</button>
                  <div ref={menuOpenId === folder.id ? menuRef : null} style={{ position: "relative", flexShrink: 0 }}>
                    <button title="Options" onClick={e => {
                        e.stopPropagation();
                        const rect = e.currentTarget.getBoundingClientRect();
                        setMenuPos({ top: rect.bottom + window.scrollY + 4, left: rect.right + window.scrollX - 140 });
                        setMenuOpenId(menuOpenId === folder.id ? null : folder.id);
                      }}
                      style={{ ...S.iconBtn("#666"), border: `1px solid ${C.ivoryDark}`, borderRadius: 7, padding: "3px 8px", fontSize: 15, letterSpacing: 1 }}>
                      ⋯
                    </button>
                    {menuOpenId === folder.id && (
                      <div className="anim-fade" style={{
                        position: "fixed", top: menuPos.top, left: Math.max(8, menuPos.left), zIndex: 9999,
                        background: "white", borderRadius: 10, boxShadow: "0 4px 24px rgba(0,0,0,0.18)",
                        border: `1px solid ${C.ivoryDark}`, minWidth: 140, overflow: "hidden",
                      }}>
                        <button onClick={e => { e.stopPropagation(); setMenuOpenId(null); setRenamingId(folder.id); setRenameVal(folder.name); }}
                          style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "11px 14px", background: "none", border: "none", cursor: "pointer", fontSize: 13, color: C.charcoal, textAlign: "left", fontFamily: "Georgia, serif" }}>
                          ✏️ Rename
                        </button>
                        <div style={{ height: 1, background: C.ivory }} />
                        <button onClick={e => { e.stopPropagation(); setMenuOpenId(null); setConfirmDel({ type: "folder", id: folder.id }); }}
                          style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "11px 14px", background: "none", border: "none", cursor: "pointer", fontSize: 13, color: C.danger, textAlign: "left", fontFamily: "Georgia, serif" }}>
                          🗑 Delete
                        </button>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          ))}

          {/* Files in current location */}
          {currentFiles.map(file => (
            <div key={file.id} style={S.fileRow}>
              <span style={{ fontSize: 18, flexShrink: 0 }}>{fileIcon(file)}</span>
              {renamingId === file.id ? (
                <input
                  ref={renameRef}
                  value={renameVal}
                  onChange={e => setRenameVal(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === "Enter") renameFile(file.id, activeFolderId, renameVal.trim() || file.name);
                    if (e.key === "Escape") setRenamingId(null);
                  }}
                  onBlur={() => renameFile(file.id, activeFolderId, renameVal.trim() || file.name)}
                  style={{ ...inputStyle, flex: 1, padding: "5px 10px", fontSize: 13 }}
                  onClick={e => e.stopPropagation()}
                />
              ) : (
                <span style={{ flex: 1, fontSize: 13, color: C.charcoal, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                  title={file.name}>
                  {file.name}
                </span>
              )}
              <span style={{ fontSize: 10, color: "#aaa", whiteSpace: "nowrap", marginRight: 4 }}>{fmtSize(file.size)}</span>
              {renamingId !== file.id && (
                <div ref={menuOpenId === file.id ? menuRef : null} style={{ position: "relative", flexShrink: 0 }}>
                  <button title="Options" onClick={e => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      setMenuPos({ top: rect.bottom + window.scrollY + 4, left: rect.right + window.scrollX - 150 });
                      setMenuOpenId(menuOpenId === file.id ? null : file.id);
                    }}
                    style={{ ...S.iconBtn("#666"), border: `1px solid ${C.ivoryDark}`, borderRadius: 7, padding: "3px 8px", fontSize: 15, letterSpacing: 1 }}>
                    ⋯
                  </button>
                  {menuOpenId === file.id && (
                    <div className="anim-fade" style={{
                      position: "fixed", top: menuPos.top, left: Math.max(8, menuPos.left), zIndex: 9999,
                      background: "white", borderRadius: 10, boxShadow: "0 4px 24px rgba(0,0,0,0.18)",
                      border: `1px solid ${C.ivoryDark}`, minWidth: 150, overflow: "hidden",
                    }}>
                      {(isImage(file) || isPdf(file)) && (
                        <>
                          <button onClick={() => { setMenuOpenId(null); setPreviewFile(file); }}
                            style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "11px 14px", background: "none", border: "none", cursor: "pointer", fontSize: 13, color: C.charcoal, textAlign: "left", fontFamily: "Georgia, serif" }}>
                            👁 View
                          </button>
                          <div style={{ height: 1, background: C.ivory }} />
                        </>
                      )}
                      <button onClick={() => { setMenuOpenId(null); const a = document.createElement("a"); a.href = file.data; a.download = file.name; a.click(); }}
                        style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "11px 14px", background: "none", border: "none", cursor: "pointer", fontSize: 13, color: C.charcoal, textAlign: "left", fontFamily: "Georgia, serif" }}>
                        ⬇ Download
                      </button>
                      <div style={{ height: 1, background: C.ivory }} />
                      <button onClick={() => { setMenuOpenId(null); setRenamingId(file.id); setRenameVal(file.name); }}
                        style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "11px 14px", background: "none", border: "none", cursor: "pointer", fontSize: 13, color: C.charcoal, textAlign: "left", fontFamily: "Georgia, serif" }}>
                        ✏️ Rename
                      </button>
                      <div style={{ height: 1, background: C.ivory }} />
                      <button onClick={() => { setMenuOpenId(null); setConfirmDel({ type: "file", id: file.id, folderId: activeFolderId }); }}
                        style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "11px 14px", background: "none", border: "none", cursor: "pointer", fontSize: 13, color: C.danger, textAlign: "left", fontFamily: "Georgia, serif" }}>
                        🗑 Delete
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}

          {/* Empty state + drop zone */}
          {currentFiles.length === 0 && !activeFolderId && fs.folders.length === 0 && !newFolderMode && (
            <div
              style={S.dropZone}
              onDragOver={e => { e.preventDefault(); setDraggingOver(true); }}
              onDragLeave={() => setDraggingOver(false)}
              onDrop={handleDrop}
              onClick={() => uploadRef.current?.click()}
            >
              <span style={{ fontSize: 32 }}>📂</span>
              <span style={{ fontSize: 13, color: "#aaa" }}>Drop files here or click Upload</span>
              <span style={{ fontSize: 11, color: "#ccc" }}>Images, PDFs, documents & more</span>
            </div>
          )}

          {currentFiles.length === 0 && (activeFolderId || fs.folders.length > 0 || newFolderMode) && (
            <div
              style={{ ...S.dropZone, marginTop: 4 }}
              onDragOver={e => { e.preventDefault(); setDraggingOver(true); }}
              onDragLeave={() => setDraggingOver(false)}
              onDrop={handleDrop}
              onClick={() => uploadRef.current?.click()}
            >
              <span style={{ fontSize: 24 }}>⬆</span>
              <span style={{ fontSize: 12, color: "#aaa" }}>
                {activeFolderId ? `Drop files into "${activeFolder?.name}"` : "Drop files or click Upload"}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* Delete confirm */}
      {confirmDel && (
        <ConfirmModal
          title={confirmDel.type === "folder" ? "Delete Folder" : "Delete File"}
          message={confirmDel.type === "folder"
            ? "This will permanently delete the folder and all its files."
            : "This file will be permanently removed."}
          confirmLabel="Delete"
          danger
          onConfirm={() => {
            if (confirmDel.type === "folder") deleteFolder(confirmDel.id);
            else deleteFile(confirmDel.id, confirmDel.folderId);
            setConfirmDel(null);
          }}
          onCancel={() => setConfirmDel(null)}
        />
      )}

      {/* File preview modal */}
      {previewFile && (
        <div className="anim-fade" style={{
          position: "fixed", inset: 0, zIndex: 3100,
          background: "rgba(0,0,0,0.86)", backdropFilter: "blur(4px)",
          display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center",
          padding: 16,
        }} onClick={e => e.target === e.currentTarget && setPreviewFile(null)}>
          <div className="anim-fade-up" style={{
            background: "#111", borderRadius: 14, overflow: "hidden",
            width: "100%", maxWidth: 860, maxHeight: "90vh",
            display: "flex", flexDirection: "column",
            boxShadow: "0 24px 80px rgba(0,0,0,0.6)",
            border: `1px solid ${C.goldDark}33`,
          }}>
            <div style={{
              display: "flex", alignItems: "center", justifyContent: "space-between",
              padding: "13px 18px", background: "#1a1a1a", borderBottom: `1px solid ${C.goldDark}22`,
            }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <span style={{ fontSize: 16 }}>{fileIcon(previewFile)}</span>
                <span style={{ color: C.gold, fontSize: 13, fontFamily: "Georgia, serif", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 320 }}>{previewFile.name}</span>
                <span style={{ color: "#555", fontSize: 11 }}>{fmtSize(previewFile.size)}</span>
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <button onClick={() => { const a = document.createElement("a"); a.href = previewFile.data; a.download = previewFile.name; a.click(); }}
                  style={{ padding: "6px 13px", background: `${C.goldDark}22`, color: C.gold, border: `1px solid ${C.goldDark}44`, borderRadius: 7, cursor: "pointer", fontSize: 11 }}>
                  ⬇ Download
                </button>
                <button onClick={() => setPreviewFile(null)}
                  style={{ background: "none", border: "none", cursor: "pointer", color: "#666", fontSize: 22, lineHeight: 1 }}>×</button>
              </div>
            </div>
            <div style={{ flex: 1, overflow: "auto", display: "flex", alignItems: "flex-start", justifyContent: "center", padding: 16, minHeight: 0 }}>
              {isPdf(previewFile) ? (
                <iframe src={previewFile.data} title={previewFile.name}
                  style={{ width: "100%", height: "72vh", border: "none", borderRadius: 8, background: "white" }} />
              ) : (
                <img src={previewFile.data} alt={previewFile.name}
                  style={{ maxWidth: "100%", maxHeight: "72vh", borderRadius: 8, objectFit: "contain", boxShadow: "0 4px 24px rgba(0,0,0,0.4)" }} />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────
// CONTACT FORM — multi-phone, multi-email
// ─────────────────────────────────────────────────────────────
function ClientForm({ initial, onSave, onCancel }) {
  const blank = {
    fullName: "", address: "", notes: "",
    phones: [{ number: "", tag: "Work" }],
    emails: [""],
    files: { folders: [], rootFiles: [] },
  };
  const normalize = c => ({
    ...c,
    phones: c.phones?.length ? c.phones : (c.phone ? [{ number: c.phone, tag: "Work" }] : [{ number: "", tag: "Work" }]),
    emails: c.emails?.length ? c.emails : (c.email ? [c.email] : [""]),
    files: c.files || { folders: [], rootFiles: [] },
  });
  const [form, setForm] = useState(initial ? normalize(initial) : blank);
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));

  return (
    <div style={{ padding: "24px 20px 40px" }}>
      <div style={{ width: 36, height: 4, background: C.ivoryDark, borderRadius: 2, margin: "0 auto 20px" }} />
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: initial?._isNew ? 10 : 24 }}>
        <h2 style={{ margin: 0, fontSize: 20, fontFamily: "Georgia, serif", fontWeight: "normal", color: C.charcoal }}>
          {initial?._isNew ? "Add New Contact" : initial ? "Edit Contact" : "New Contact"}
        </h2>
        <button onClick={onCancel} style={{ background: "none", border: "none", fontSize: 22, cursor: "pointer", color: "#aaa" }}>×</button>
      </div>
      {initial?._isNew && (
        <div style={{ background:`${C.goldDark}18`, border:`1px solid ${C.goldDark}44`, borderRadius:10, padding:"10px 14px", marginBottom:18, fontSize:12, color:C.goldDark }}>
          ← Adding new contact from Deal or Org form. Save to return.
        </div>
      )}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14 }}>
        <FormField label="Full Name" value={form.fullName} onChange={v => set("fullName", v)} required span2 />
        <AddressField label="Address" value={form.address} onChange={v => set("address", v)} span2 />
        <MultiPhoneField phones={form.phones} onChange={v => set("phones", v)} />
        <MultiEmailField emails={form.emails} onChange={v => set("emails", v)} />
        <ContactFileManager value={form.files} onChange={v => set("files", v)} />
        <FormField label="Notes" value={form.notes} onChange={v => set("notes", v)} textarea span2 />
      </div>
      <div style={{ display: "flex", gap: 10, marginTop: 24 }}>
        <button onClick={onCancel} className="btn-transition" style={{ flex:1, padding:"14px", background:"white", border:`1.5px solid ${C.ivoryDark}`, borderRadius:12, cursor:"pointer", fontSize:13, color:C.charcoal }}>Cancel</button>
        <button onClick={() => { if(!form.fullName.trim()){alert("Name required.");return;} onSave(form); }} className="btn-transition" style={{ flex:2, padding:"14px", background:C.goldDark, color:"white", border:"none", borderRadius:12, cursor:"pointer", fontSize:13, fontWeight:"bold", letterSpacing:1 }}>
          {initial && !initial._isNew ? "SAVE CHANGES" : "ADD CONTACT"}
        </button>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────
// CONTACT CARD (clean — no pipeline/files)
// ─────────────────────────────────────────────────────────────
function ClientCard({ client, onEdit, onDelete }) {
  const [expanded, setExpanded]           = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  return (
    <>
      <div className="card-hover" style={{
        background: "white", borderRadius: 14, marginBottom: 10, overflow: "visible",
        border: `1px solid ${C.ivoryDark}`, borderLeft: `4px solid ${C.goldDark}`,
        boxShadow: expanded ? "0 4px 24px rgba(0,0,0,0.08)" : "0 1px 4px rgba(0,0,0,0.05)",
        transition: "box-shadow 0.2s",
      }}>
        <div style={{
          padding: "14px 16px", display: "flex", alignItems: "center",
          justifyContent: "space-between", gap: 10,
        }}>
          {/* Clickable area — avatar + name */}
          <div onClick={() => setExpanded(v => !v)} style={{ display: "flex", alignItems: "center", gap: 12, flex: 1, minWidth: 0, cursor: "pointer" }}>
            <div style={{
              width: 40, height: 40, borderRadius: "50%", flexShrink: 0,
              background: `${C.goldDark}22`, display: "flex", alignItems: "center",
              justifyContent: "center", fontSize: 16, color: C.goldDark, fontWeight: "bold",
            }}>{client.fullName.charAt(0).toUpperCase()}</div>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: "bold", color: C.charcoal, fontSize: 14, fontFamily: "Georgia, serif", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{client.fullName}</div>
              <div style={{ color: "#999", fontSize: 11, marginTop: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{(client.emails||[])[0] || (client.phones||[])[0]?.number || client.email || client.phone || "No contact info"}</div>
            </div>
          </div>
          {/* Right side: chevron + three-dot menu */}
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
            <span onClick={() => setExpanded(v => !v)} style={{ color: C.gold, fontSize: 14, transform: expanded ? "rotate(180deg)" : "none", transition: "transform 0.2s", cursor: "pointer", padding: "4px 6px" }}>▾</span>
            <ThreeDotMenu items={[
              { icon: "✏️", label: "Edit Contact",   onClick: () => onEdit(client) },
              { icon: "🗑",  label: "Delete Contact", onClick: () => setConfirmDelete(true), danger: true },
            ]} />
          </div>
        </div>

        {expanded && (
          <div className="anim-fade-up" style={{ padding: "4px 16px 18px", borderTop: `1px solid ${C.ivory}` }}>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, marginTop: 14, marginBottom: 14 }}>
              {(client.phones||[]).filter(p=>p.number).length>0 && (
                <div>
                  <div style={{ ...fieldLabel, marginBottom: 3 }}>PHONE</div>
                  {(client.phones||[]).filter(p=>p.number).map((p,i)=>(
                    <div key={i} style={{ marginBottom:3 }}>
                      <a href={`tel:${p.number}`} style={{ color:C.charcoal, fontSize:13, textDecoration:"none", borderBottom:`1px solid ${C.gold}` }}>{p.number}</a>
                      <span style={{ fontSize:9, color:"#aaa", marginLeft:5 }}>({p.tag})</span>
                    </div>
                  ))}
                </div>
              )}
              {(client.emails||[]).filter(Boolean).length>0 && (
                <div>
                  <div style={{ ...fieldLabel, marginBottom: 3 }}>EMAIL</div>
                  {(client.emails||[]).filter(Boolean).map((e,i)=>(
                    <div key={i} style={{ marginBottom:3, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>
                      <a href={`mailto:${e}`} style={{ color:C.charcoal, fontSize:13, textDecoration:"none", borderBottom:`1px solid ${C.gold}` }}>{e}</a>
                    </div>
                  ))}
                </div>
              )}
              {client.address && <div style={{ gridColumn: "1/-1" }}><div style={{ ...fieldLabel, marginBottom: 3 }}>ADDRESS</div><a href={`https://maps.google.com/?q=${encodeURIComponent(client.address)}`} target="_blank" rel="noopener noreferrer" style={{ color: C.charcoal, fontSize: 13, textDecoration: "none", borderBottom: `1px solid ${C.gold}` }}>📍 {client.address}</a></div>}
              {client.notes && <div style={{ gridColumn: "1/-1" }}><div style={{ ...fieldLabel, marginBottom: 3 }}>NOTES</div><div style={{ background: C.bg, borderRadius: 8, padding: "10px 12px", fontSize: 13, color: C.charcoal, lineHeight: 1.6 }}>{client.notes}</div></div>}
              {client.createdBy && <div style={{ gridColumn: "1/-1" }}><div style={{ ...fieldLabel, marginBottom: 3 }}>CREATED BY</div><div style={{ fontSize: 13, color: C.charcoal }}>👤 {client.createdBy}</div></div>}
            </div>
          </div>
        )}
      </div>
      {confirmDelete && <ConfirmModal title="Delete Contact" message={`Remove "${client.fullName}"? This cannot be undone.`} confirmLabel="Delete" danger onConfirm={() => { onDelete(client.id); setConfirmDelete(false); }} onCancel={() => setConfirmDelete(false)} />}
    </>
  );
}

// ─────────────────────────────────────────────────────────────
// CONTACTS VIEW (renamed from Clients; no pipeline here)
// ─────────────────────────────────────────────────────────────
function ClientsView({ clients, onAdd, onEdit, onDelete }) {
  const [q, setQ]       = useState("");
  const [sortBy, setSortBy] = useState("newest");

  const filtered = clients
    .filter(c => !q || [c.fullName, c.email, c.phone, c.address, c.notes].some(f => (f||"").toLowerCase().includes(q.toLowerCase())))
    .sort((a,b) => sortBy==="name" ? a.fullName.localeCompare(b.fullName) : b.id-a.id);

  return (
    <div style={{ padding:"20px 16px 32px", maxWidth:800, margin:"0 auto", width:"100%" }}>
      <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", marginBottom:20, flexWrap:"wrap", gap:12 }}>
        <div>
          <div style={{ color:C.goldDark, fontSize:9, letterSpacing:4, marginBottom:4 }}>DIRECTORY</div>
          <h2 style={{ margin:0, fontSize:22, fontFamily:"Georgia, serif", fontWeight:"normal", color:C.charcoal }}>
            Contacts <span style={{ color:"#bbb", fontSize:16 }}>({clients.length})</span>
          </h2>
        </div>
        <button onClick={onAdd} className="btn-transition" style={{
          padding:"12px 20px", background:C.charcoal, color:C.gold,
          border:"none", borderRadius:12, cursor:"pointer", fontSize:12, letterSpacing:2,
          display:"flex", alignItems:"center", gap:8,
        }}>
          <span style={{ fontSize:18 }}>+</span> NEW CONTACT
        </button>
      </div>

      <div style={{ background:"white", borderRadius:14, padding:"14px", marginBottom:16, border:`1px solid ${C.ivoryDark}` }}>
        <input type="text" placeholder="🔍  Search contacts by name, email, phone…" value={q} onChange={e=>setQ(e.target.value)}
          style={{...inputStyle, marginBottom:10, fontSize:13}} />
        <div style={{ display:"flex", gap:8, flexWrap:"wrap", alignItems:"center" }}>
          <select value={sortBy} onChange={e=>setSortBy(e.target.value)}
            style={{ flex:1, minWidth:120, padding:"9px 12px", background:C.bg, border:`1.5px solid ${C.ivoryDark}`, borderRadius:8, fontSize:12, cursor:"pointer" }}>
            <option value="newest">Newest First</option>
            <option value="name">Name A–Z</option>
          </select>
          <button onClick={()=>{
            const headers = ["Full Name","Phone","Email","Address","Notes","Created At"];
            const rows = filtered.map(c=>[
              c.fullName,
              (c.phones||[]).map(p=>p.number).filter(Boolean).join("; "),
              (c.emails||[]).filter(Boolean).join("; "),
              c.address||"",
              c.notes||"",
              c.createdAt||"",
            ]);
            const csv = [headers,...rows].map(r=>r.map(v=>`"${String(v).replace(/"/g,'""')}"`).join(",")).join("\n");
            const blob = new Blob([csv],{type:"text/csv"});
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a"); a.href=url; a.download="contacts.csv"; a.click(); URL.revokeObjectURL(url);
          }} className="btn-transition" style={{
            padding:"9px 16px", background:C.success, color:"white", border:"none",
            borderRadius:8, cursor:"pointer", fontSize:11, fontWeight:"bold", letterSpacing:0.5,
            whiteSpace:"nowrap", flexShrink:0,
          }}>
            Export to Excel
          </button>
        </div>
      </div>

      <div style={{ color:"#aaa", fontSize:11, marginBottom:12 }}>{filtered.length} contact{filtered.length!==1?"s":""}</div>

      {filtered.length===0
        ? <div style={{ textAlign:"center", padding:"50px 0", color:"#bbb", fontSize:14 }}>No contacts. <span style={{ color:C.goldDark, cursor:"pointer" }} onClick={onAdd}>Add one →</span></div>
        : filtered.map(c => <ClientCard key={c.id} client={c} onEdit={onEdit} onDelete={onDelete} />)
      }
    </div>
  );
}

// ─────────────────────────────────────────────────────────────
// DASHBOARD
// ─────────────────────────────────────────────────────────────
function Dashboard({ lenders, clients, deals, onCategorySelect, onNavigate, user }) {
  const totalDealValue = (deals||[]).reduce((s,d)=>s+(d.value||0),0); // all-time total
  const priorityDeals  = (deals||[]).filter(d=>d.dealType==="Priority").length;
  const recentClients  = [...clients].sort((a,b)=>b.id-a.id).slice(0,5);

  // Pipeline columns — group clients by stage
  const pipelineStages = DEAL_STAGES.filter(s=>s.id!=="cancelled" && s.id!=="completed");
  const dealsByStage   = id => (deals||[]).filter(d=>d.dealStage===id);

  const kpis = [
    { label:"Total Contacts", value:clients.length,      color:C.goldDark, icon:"👤", sub:"all time · directory" },
    { label:"Total Deals",    value:(deals||[]).length,  color:C.info,     icon:"🤝", sub:`${fmt$(totalDealValue)} all-time value` },
    { label:"Priority Deals", value:priorityDeals,       color:C.danger,   icon:"🔴", sub:"all-time priority" },
  ];

  return (
    <div style={{ padding:"20px 16px 90px", maxWidth:1200, margin:"0 auto", width:"100%" }}>

      {/* ── Greeting ── */}
      <div style={{ marginBottom:20 }}>
        <div style={{ color:C.goldDark, fontSize:9, letterSpacing:4, marginBottom:4 }}>HISTORICAL OVERVIEW · ALL TIME</div>
        <h1 style={{ color:C.charcoal, margin:0, fontSize:24, fontFamily:"Georgia, serif", fontWeight:"normal" }}>
          Good day, {user.name}
        </h1>
        <div style={{ color:"#aaa", fontSize:12, marginTop:4 }}>{(deals||[]).length} total deals since inception &nbsp;·&nbsp; {(deals||[]).filter(d=>d.dealStage!=="cancelled" && d.dealStage!=="completed").length} currently active</div>
      </div>

      {/* ── KPI Banner — 3 cols ── */}
      <div style={{ display:"grid", gridTemplateColumns:"repeat(3, 1fr)", gap:10, marginBottom:20 }}>
        {kpis.map((k,i) => (
          <div key={i} style={{
            background:"white", borderRadius:14, padding:"16px 14px",
            border:`1px solid ${C.ivoryDark}`, borderTop:`4px solid ${k.color}`,
            boxShadow:"0 1px 4px rgba(0,0,0,0.04)",
          }}>
            <div style={{ display:"flex", justifyContent:"space-between", alignItems:"flex-start" }}>
              <div>
                <div style={{ fontSize:9, color:"#aaa", letterSpacing:2, marginBottom:6 }}>{k.label.toUpperCase()}</div>
                <div style={{ fontSize:20, fontWeight:"bold", fontFamily:"Georgia, serif", color:C.charcoal }}>{k.value}</div>
                <div style={{ fontSize:10, color:"#bbb", marginTop:4 }}>{k.sub}</div>
              </div>
              <span style={{ fontSize:18, opacity:0.7 }}>{k.icon}</span>
            </div>
          </div>
        ))}
      </div>

      {/* ── Workspace: single col on mobile, 2-col on wider screens ── */}
      <div style={{ display:"grid", gridTemplateColumns:"minmax(0,1fr)", gap:16, alignItems:"start" }}>

        {/* PIPELINE — Deals by stage */}
        <div>
          <div style={{ fontSize:9, color:"#aaa", letterSpacing:3, marginBottom:12 }}>ACTIVE PIPELINE · DEAL STAGES</div>
          <div style={{ display:"flex", flexDirection:"column", gap:8 }}>
            {pipelineStages.filter(s=>dealsByStage(s.id).length>0).map(s => {
              const stagDeals = dealsByStage(s.id);
              return (
                <div key={s.id} style={{ background:"white", borderRadius:12, border:`1px solid ${C.ivoryDark}`, borderLeft:`4px solid ${s.color}`, overflow:"hidden" }}>
                  <div style={{ padding:"10px 14px", display:"flex", alignItems:"center", justifyContent:"space-between", background:s.bg, borderBottom:`1px solid ${s.color}22` }}>
                    <div style={{ display:"flex", alignItems:"center", gap:8 }}>
                      <span style={{ fontSize:14 }}>{s.icon}</span>
                      <span style={{ fontSize:11, fontWeight:"bold", color:s.color }}>{s.label}</span>
                    </div>
                    <span style={{ fontSize:10, fontWeight:"bold", color:s.color, background:"white", padding:"2px 8px", borderRadius:10, border:`1px solid ${s.color}33` }}>{stagDeals.length}</span>
                  </div>
                  {stagDeals.map(d => {
                    const cl  = clients.find(c=>c.id===Number(d.contactId));
                    const isPri = d.dealType==="Priority";
                    return (
                      <div key={d.id} style={{ padding:"10px 14px", display:"flex", alignItems:"center", justifyContent:"space-between", gap:10, borderBottom:`1px solid ${C.ivory}`, background: isPri ? "#FFF5F5" : "white" }}>
                        <div style={{ display:"flex", alignItems:"center", gap:10, flex:1, minWidth:0 }}>
                          <div style={{ width:30, height:30, borderRadius:"50%", flexShrink:0, background: isPri ? `${C.danger}22` : `${s.color}22`, display:"flex", alignItems:"center", justifyContent:"center", fontSize:11, color: isPri ? C.danger : s.color, fontWeight:"bold" }}>
                            {isPri ? "!" : (cl?.fullName||"?").charAt(0)}
                          </div>
                          <div style={{ minWidth:0 }}>
                            <div style={{ fontSize:12, fontWeight:"bold", color: isPri ? C.danger : C.charcoal, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>
                              {d.address||"No address"}
                              {isPri && <span style={{ marginLeft:6, fontSize:9, color:C.danger }}>● PRIORITY</span>}
                            </div>
                            <div style={{ fontSize:10, color:"#999" }}>{cl?.fullName||"—"}</div>
                          </div>
                        </div>
                        <div style={{ textAlign:"right", flexShrink:0 }}>
                          <div style={{ fontSize:12, fontWeight:"bold", fontFamily:"Georgia, serif", color: isPri ? C.danger : C.goldDark }}>{fmt$(d.value)}</div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })}
            {(deals||[]).filter(d=>d.dealStage!=="cancelled").length===0 && (
              <div style={{ textAlign:"center", padding:"40px 0", color:"#bbb", fontSize:13 }}>
                No active deals in pipeline.
                <span style={{ color:C.goldDark, cursor:"pointer", marginLeft:6 }} onClick={()=>onNavigate("deals")}>Add one →</span>
              </div>
            )}
          </div>
        </div>

        {/* RIGHT — Recent activity + quick stats */}
        <div style={{ display:"flex", flexDirection:"column", gap:14 }}>

          {/* Recent Clients */}
          <div style={{ background:"white", borderRadius:14, padding:"16px", border:`1px solid ${C.ivoryDark}` }}>
            <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:12 }}>
              <div style={{ fontSize:9, color:"#aaa", letterSpacing:3 }}>RECENT CLIENTS</div>
              <button onClick={()=>onNavigate("clients")} style={{ background:"none", border:"none", cursor:"pointer", color:C.goldDark, fontSize:11 }}>All →</button>
            </div>
            {recentClients.map(c => (
              <div key={c.id} style={{ display:"flex", alignItems:"center", gap:10, padding:"8px 0", borderBottom:`1px solid ${C.ivory}` }}>
                <div style={{ width:30, height:30, borderRadius:"50%", flexShrink:0, background:`${C.goldDark}22`, display:"flex", alignItems:"center", justifyContent:"center", fontSize:12, color:C.goldDark, fontWeight:"bold" }}>
                  {c.fullName.charAt(0)}
                </div>
                <div style={{ flex:1, minWidth:0 }}>
                  <div style={{ fontSize:12, fontWeight:"bold", color:C.charcoal, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>{c.fullName}</div>
                  <div style={{ fontSize:10, color:"#aaa", marginTop:1 }}>{(c.emails||[])[0] || (c.phones||[])[0]?.number || "—"}</div>
                </div>
              </div>
            ))}
          </div>

          {/* Recent Deals */}
          {(deals||[]).length > 0 && (
            <div style={{ background:"white", borderRadius:14, padding:"16px", border:`1px solid ${C.ivoryDark}` }}>
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:12 }}>
                <div style={{ fontSize:9, color:"#aaa", letterSpacing:3 }}>RECENT DEALS</div>
                <button onClick={()=>onNavigate("deals")} style={{ background:"none", border:"none", cursor:"pointer", color:C.goldDark, fontSize:11 }}>All →</button>
              </div>
              {[...(deals||[])].sort((a,b)=>b.id-a.id).slice(0,4).map(d => (
                <div key={d.id} style={{ padding:"8px 0", borderBottom:`1px solid ${C.ivory}` }}>
                  <div style={{ fontSize:12, fontWeight:"bold", color:C.charcoal, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>{d.address||"—"}</div>
                  <div style={{ display:"flex", justifyContent:"space-between", marginTop:3 }}>
                    <span style={{ fontSize:10, color:"#999" }}>{d.closingDate ? `Close: ${d.closingDate}` : "No date set"}</span>
                    <span style={{ fontSize:11, fontWeight:"bold", color:C.goldDark, fontFamily:"Georgia, serif" }}>{fmt$(d.value)}</span>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Stage summary mini-chart */}
          <div style={{ background:"white", borderRadius:14, padding:"16px", border:`1px solid ${C.ivoryDark}` }}>
            <div style={{ fontSize:9, color:"#aaa", letterSpacing:3, marginBottom:10 }}>STAGE BREAKDOWN</div>
            {DEAL_STAGES.filter(s=>s.id!=="cancelled" && s.id!=="completed").map(s => {
              const cnt = dealsByStage(s.id).length;
              if (cnt===0) return null;
              const pct = Math.round((cnt/((deals||[]).length||1))*100)||0;
              return (
                <div key={s.id} style={{ marginBottom:8 }}>
                  <div style={{ display:"flex", justifyContent:"space-between", marginBottom:3 }}>
                    <span style={{ fontSize:10, color:s.color, fontWeight:"bold" }}>{s.icon} {s.label}</span>
                    <span style={{ fontSize:10, color:"#aaa" }}>{cnt}</span>
                  </div>
                  <div style={{ height:5, background:"#F3F4F6", borderRadius:3 }}>
                    <div style={{ height:"100%", width:`${pct}%`, background:s.color, borderRadius:3, transition:"width 0.5s" }} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────
// LENDER CARD
// ─────────────────────────────────────────────────────────────
// Inline Terms & Conditions viewer for LenderCard
function LenderTermsViewer({ fileName, fileData }) {
  const [viewerOpen, setViewerOpen] = useState(false);
  const isPdf = fileName && fileName.toLowerCase().endsWith(".pdf");

  const handleDownload = () => {
    if (!fileData) return;
    const a = document.createElement("a");
    a.href = fileData;
    a.download = fileName || "document";
    a.click();
  };

  return (
    <div>
      <div style={fieldLabel}>TERMS &amp; CONDITIONS</div>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <span style={{ fontSize: 12, color: C.goldDark }}>{isPdf ? "📄" : "🖼️"} {fileName}</span>
        {fileData && (
          <>
            <button onClick={() => setViewerOpen(true)} className="btn-transition" style={{
              padding: "5px 12px", background: C.charcoal, color: C.gold,
              border: "none", borderRadius: 7, cursor: "pointer", fontSize: 10, letterSpacing: 1,
            }}>
              View {isPdf ? "PDF" : "Doc"}
            </button>
            <button onClick={handleDownload} className="btn-transition" style={{
              padding: "5px 12px", background: `${C.goldDark}18`, color: C.goldDark,
              border: `1px solid ${C.goldDark}44`, borderRadius: 7, cursor: "pointer", fontSize: 10, letterSpacing: 1,
            }}>
              ⬇ Download
            </button>
          </>
        )}
      </div>
      {viewerOpen && fileData && (
        <div className="anim-fade" style={{
          position: "fixed", inset: 0, zIndex: 3000,
          background: "rgba(0,0,0,0.82)", backdropFilter: "blur(4px)",
          display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center",
          padding: 16,
        }} onClick={e => e.target === e.currentTarget && setViewerOpen(false)}>
          <div className="anim-fade-up" style={{
            background: "#111", borderRadius: 14, overflow: "hidden",
            width: "100%", maxWidth: 820,
            maxHeight: "90vh", display: "flex", flexDirection: "column",
            boxShadow: "0 24px 80px rgba(0,0,0,0.6)",
            border: `1px solid ${C.goldDark}33`,
          }}>
            <div style={{
              display: "flex", alignItems: "center", justifyContent: "space-between",
              padding: "14px 20px", borderBottom: `1px solid ${C.goldDark}22`, background: "#1a1a1a",
            }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <span style={{ fontSize: 16 }}>{isPdf ? "📄" : "🖼️"}</span>
                <span style={{ color: C.gold, fontSize: 13, fontFamily: "Georgia, serif", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 300 }}>{fileName}</span>
              </div>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <button onClick={handleDownload} className="btn-transition" style={{
                  padding: "7px 14px", background: `${C.goldDark}22`, color: C.gold,
                  border: `1px solid ${C.goldDark}44`, borderRadius: 8,
                  cursor: "pointer", fontSize: 11, letterSpacing: 1, display: "flex", alignItems: "center", gap: 5,
                }}>⬇ Download</button>
                <button onClick={() => setViewerOpen(false)} style={{
                  background: "none", border: "none", cursor: "pointer",
                  color: "#888", fontSize: 22, lineHeight: 1, padding: "2px 6px",
                }}>×</button>
              </div>
            </div>
            <div style={{ flex: 1, overflow: "auto", display: "flex", alignItems: "flex-start", justifyContent: "center", padding: 16, minHeight: 0 }}>
              {isPdf ? (
                <iframe src={fileData} title={fileName} style={{ width: "100%", height: "72vh", border: "none", borderRadius: 8, background: "white" }} />
              ) : (
                <img src={fileData} alt={fileName} style={{ maxWidth: "100%", maxHeight: "72vh", borderRadius: 8, objectFit: "contain", boxShadow: "0 4px 24px rgba(0,0,0,0.4)" }} />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function LenderCard({ lender, onEdit, onDelete }) {
  const [expanded, setExpanded]         = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  return (
    <>
      <div className="card-hover" style={{
        background: "white", border: `1px solid ${C.ivoryDark}`,
        borderRadius: 14, marginBottom: 10, overflow: "hidden",
        boxShadow: expanded ? "0 4px 20px rgba(0,0,0,0.07)" : "0 1px 4px rgba(0,0,0,0.04)",
        transition: "box-shadow 0.2s",
      }}>
        <div onClick={() => setExpanded(v => !v)} style={{
          padding: "14px 16px", display: "flex",
          alignItems: "center", justifyContent: "space-between",
          cursor: "pointer", flexWrap: "wrap", gap: 8,
        }}>
          <div style={{ flex: 1 }}>
            <div style={{ fontWeight: "bold", color: C.charcoal, fontSize: 14, fontFamily: "Georgia, serif" }}>{lender.name}</div>
            <div style={{ color: "#999", fontSize: 11, marginTop: 2 }}>{lender.loanOfficer ? `${lender.loanOfficer} · ` : ""}{lender.lenderType} · {(lender.locations && lender.locations.length ? lender.locations : lender.location ? [lender.location] : []).join(", ") || "—"}{lender.city ? ` · ${lender.city}` : ""}</div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexShrink: 0 }}>
            <div style={{ textAlign: "right" }}>
              <div style={{ color: C.goldDark, fontWeight: "bold", fontSize: 17, fontFamily: "Georgia, serif" }}>{lender.rate}%</div>
              <div style={{ color: "#ccc", fontSize: 9, letterSpacing: 1 }}>RATE</div>
            </div>
            <span style={{ color: C.gold, fontSize: 16, transform: expanded ? "rotate(180deg)" : "none", transition: "transform 0.2s" }}>▾</span>
          </div>
        </div>
        {expanded && (
          <div className="anim-fade-up" style={{ padding: "4px 16px 18px", borderTop: `1px solid ${C.ivory}` }}>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 14, marginTop: 14 }}>
              {lender.address  && <div style={{ gridColumn: "1/-1" }}><div style={fieldLabel}>ADDRESS</div><a href={`https://maps.google.com/?q=${encodeURIComponent(lender.address)}`} target="_blank" rel="noopener noreferrer" style={{ color: C.charcoal, fontSize: 13, textDecoration: "none", borderBottom: `1px solid ${C.gold}` }}>📍 {lender.address}</a></div>}
              {lender.email    && <div><div style={fieldLabel}>EMAIL</div><a href={`mailto:${lender.email}`} style={{ color: C.charcoal, fontSize: 13, textDecoration: "none", borderBottom: `1px solid ${C.gold}` }}>{lender.email}</a></div>}
              {(lender.emails || []).filter(Boolean).map((e, i) => (
                <div key={`email-${i}`}><div style={fieldLabel}>EMAIL</div><a href={`mailto:${e}`} style={{ color: C.charcoal, fontSize: 13, textDecoration: "none", borderBottom: `1px solid ${C.gold}` }}>{e}</a></div>
              ))}
              {(lender.phones || []).filter(p => p && p.number).map((p, i) => (
                <div key={`phone-${i}`}><div style={fieldLabel}>{(p.tag || "PHONE").toUpperCase()}</div><a href={`tel:${p.number}`} style={{ color: C.charcoal, fontSize: 13, textDecoration: "none", borderBottom: `1px solid ${C.gold}` }}>{p.number}</a></div>
              ))}
              {lender.assistantName && <div style={{ gridColumn: "1/-1" }}><div style={fieldLabel}>ASSISTANT</div><div style={{ color: C.charcoal, fontSize: 13 }}>{lender.assistantName}</div></div>}
              {(lender.assistantEmails || []).filter(Boolean).map((e, i) => (
                <div key={`a-email-${i}`}><div style={fieldLabel}>ASSISTANT EMAIL</div><a href={`mailto:${e}`} style={{ color: C.charcoal, fontSize: 13, textDecoration: "none", borderBottom: `1px solid ${C.gold}` }}>{e}</a></div>
              ))}
              {(lender.assistantPhones || []).filter(p => p && p.number).map((p, i) => (
                <div key={`a-phone-${i}`}><div style={fieldLabel}>ASSISTANT {(p.tag || "PHONE").toUpperCase()}</div><a href={`tel:${p.number}`} style={{ color: C.charcoal, fontSize: 13, textDecoration: "none", borderBottom: `1px solid ${C.gold}` }}>{p.number}</a></div>
              ))}
              {lender.termsFileName && <div style={{ gridColumn: "1/-1" }}><LenderTermsViewer fileName={lender.termsFileName} fileData={lender.termsFileData} /></div>}
              <div><div style={fieldLabel}>TYPE</div><div style={{ color: C.charcoal, fontSize: 13 }}>{lender.lenderType}</div></div>
              <div><div style={fieldLabel}>MIN LOAN</div><div style={{ color: C.charcoal, fontSize: 13 }}>{lender.minLoan ? "$" + Number(lender.minLoan).toLocaleString("fr-FR").replace(/,/g, " ") : "—"}</div></div>
              <div><div style={fieldLabel}>MAX LOAN</div><div style={{ color: C.charcoal, fontSize: 13 }}>{lender.maxLoan ? "$" + Number(lender.maxLoan).toLocaleString("fr-FR").replace(/,/g, " ") : "—"}</div></div>
              {lender.createdBy && (
                <div>
                  <div style={fieldLabel}>CREATED BY</div>
                  <div style={{ color: C.charcoal, fontSize: 13, display: "flex", alignItems: "center", gap: 5 }}>
                    <span>👤</span> {lender.createdBy}
                  </div>
                </div>
              )}
            </div>
            {lender.notes && (
              <div style={{ marginTop: 14, background: C.bg, borderRadius: 10, padding: "12px 14px" }}>
                <div style={{ color: C.goldDark, fontSize: 9, letterSpacing: 2, marginBottom: 4 }}>NOTES</div>
                <div style={{ color: C.charcoal, fontSize: 13, lineHeight: 1.65 }}>{lender.notes}</div>
              </div>
            )}
            <div style={{ display: "flex", gap: 10, marginTop: 16, paddingTop: 14, borderTop: `1px solid ${C.ivory}` }}>
              <button onClick={e => { e.stopPropagation(); onEdit(lender); }} className="btn-transition"
                style={{ padding: "10px 20px", background: C.charcoal, color: C.gold, border: "none", borderRadius: 10, cursor: "pointer", fontSize: 11, letterSpacing: 1 }}>EDIT</button>
              <button onClick={e => { e.stopPropagation(); setConfirmDelete(true); }} className="btn-transition"
                style={{ background: "none", border: "none", padding: "10px 4px", color: C.danger, fontSize: 12, cursor: "pointer", textDecoration: "underline" }}>Delete</button>
            </div>
          </div>
        )}
      </div>
      {confirmDelete && (
        <ConfirmModal
          title="Delete Lender"
          message={`Remove "${lender.name}"? This cannot be undone.`}
          confirmLabel="Delete"
          danger
          onConfirm={() => { onDelete(lender.id); setConfirmDelete(false); }}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </>
  );
}

// ─────────────────────────────────────────────────────────────
// LENDER LIST / LOCATION / CATEGORY
// ─────────────────────────────────────────────────────────────
function CategorySelect({ onSelect }) {
  const icons = ["🏢","🔄","🏗️","🏠","💸"];
  const descs = ["Long-term financing","Bridge to permanent","Ground-up construction","Owner-occupied commercial","Short-term hard money loans"];
  return (
    <div style={{ padding: "20px 16px 90px", maxWidth: 900, margin: "0 auto", width: "100%" }}>
      <div style={{ marginBottom: 24 }}>
        <div style={{ color: C.goldDark, fontSize: 9, letterSpacing: 4, marginBottom: 4 }}>SELECT CATEGORY</div>
        <h2 style={{ color: C.charcoal, margin: 0, fontSize: 22, fontFamily: "Georgia, serif", fontWeight: "normal" }}>Mortgage Categories</h2>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 14 }}>
        {CATEGORIES.map((cat, i) => (
          <div key={cat} onClick={() => onSelect(cat)} className="card-hover"
            style={{ background: "white", border: `1px solid ${C.ivoryDark}`, borderRadius: 14, padding: "24px 18px", cursor: "pointer", textAlign: "center" }}>
            <div style={{ fontSize: 30, marginBottom: 10 }}>{icons[i]}</div>
            <div style={{ fontFamily: "Georgia, serif", fontSize: 14, fontWeight: "bold", color: C.charcoal }}>{cat}</div>
            <div style={{ fontSize: 11, color: "#999", marginTop: 6, lineHeight: 1.55 }}>{descs[i]}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

function LocationSelect({ category, lenders, onSelect, onAdd }) {
  const locs = ["All Locations", ...new Set(lenders.filter(l => l.category === category).map(l => l.location))];
  const counts = loc => loc === "All Locations"
    ? lenders.filter(l => l.category === category).length
    : lenders.filter(l => l.category === category && l.location === loc).length;
  return (
    <div style={{ padding: "20px 16px 90px", maxWidth: 900, margin: "0 auto", width: "100%" }}>
      <div style={{ color: "#bbb", fontSize: 11, marginBottom: 20, display: "flex", gap: 6, alignItems: "center" }}>
        <span style={{ color: C.goldDark }}>{category}</span>
        <span>›</span>
        <span>Select Location</span>
      </div>
      {/* Header row with title + Add Lender button */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 20, flexWrap: "wrap", gap: 12 }}>
        <div>
          <div style={{ color: C.goldDark, fontSize: 9, letterSpacing: 4, marginBottom: 4 }}>{category.toUpperCase()}</div>
          <h2 style={{ color: C.charcoal, margin: 0, fontSize: 22, fontFamily: "Georgia, serif", fontWeight: "normal" }}>Select Location</h2>
        </div>
        <button onClick={onAdd} className="btn-transition" style={{
          padding: "12px 20px", background: C.charcoal, color: C.gold,
          border: "none", borderRadius: 12, cursor: "pointer",
          fontSize: 12, letterSpacing: 2,
          display: "flex", alignItems: "center", gap: 8,
        }}>
          <span style={{ fontSize: 16 }}>+</span> ADD LENDER
        </button>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12 }}>
        {locs.map(loc => (
          <div key={loc} onClick={() => onSelect(loc)} className="card-hover"
            style={{ background: "white", border: `1px solid ${C.ivoryDark}`, borderLeft: `4px solid ${C.gold}`, borderRadius: 14, padding: "16px 18px", cursor: "pointer" }}>
            <div style={{ fontSize: 13, fontWeight: "bold", color: C.charcoal }}>{loc}</div>
            <div style={{ fontSize: 11, color: "#999", marginTop: 6 }}>{counts(loc)} lender{counts(loc) !== 1 ? "s" : ""}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

function LenderList({ lenders, category, location, onEdit, onDelete, onAdd, onBack }) {
  const filtered = lenders.filter(l =>
    l.category === category && (location === "All Locations" || l.location === location)
  );
  return (
    <div style={{ padding: "20px 16px 90px", maxWidth: 1000, margin: "0 auto", width: "100%" }}>
      <div style={{ color: "#bbb", fontSize: 11, marginBottom: 16, display: "flex", gap: 6, alignItems: "center" }}>
        <span style={{ color: C.goldDark, cursor: "pointer" }} onClick={onBack}>← {category}</span>
        <span>›</span>
        <span>{location}</span>
      </div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 22, flexWrap: "wrap", gap: 12 }}>
        <div>
          <div style={{ color: C.goldDark, fontSize: 9, letterSpacing: 4, marginBottom: 4 }}>{category.toUpperCase()}</div>
          <h2 style={{ color: C.charcoal, margin: 0, fontSize: 22, fontFamily: "Georgia, serif", fontWeight: "normal" }}>
            {location} <span style={{ color: "#bbb", fontSize: 15 }}>({filtered.length})</span>
          </h2>
        </div>
        <button onClick={onAdd} className="btn-transition" style={{
          padding: "12px 20px", background: C.charcoal, color: C.gold,
          border: "none", borderRadius: 12, cursor: "pointer",
          fontSize: 12, letterSpacing: 2,
        }}>+ ADD LENDER</button>
      </div>
      {filtered.length === 0 ? (
        <div style={{ textAlign: "center", color: "#aaa", padding: "60px 0", fontSize: 14 }}>No lenders found. Add one!</div>
      ) : filtered.map(l => <LenderCard key={l.id} lender={l} onEdit={onEdit} onDelete={onDelete} />)}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────
// SEARCH VIEW
// ─────────────────────────────────────────────────────────────
function SearchView({ lenders, onEdit, onDelete, onAdd }) {
  const [q, setQ]           = useState("");
  const [catFilter, setCat] = useState("All");
  const [locFilter, setLoc] = useState("");   // empty = no filter (show all)

  // Build location list dynamically from actual lender data
  const allLocs = [...new Set(
    lenders.flatMap(l => Array.isArray(l.locations) && l.locations.length ? l.locations : l.location ? [l.location] : [])
  )].filter(Boolean).sort();

  const results = lenders
    .filter(l => {
      const qLow = q.toLowerCase();
      const match = !q || [l.name, l.loanOfficer, l.email, ...(l.emails || []), ...(l.phones || []).map(p => p?.number), l.lenderType, l.notes, String(l.rate), l.assistantName, ...(l.assistantEmails || []), ...(l.assistantPhones || []).map(p => p?.number)]
        .some(f => (f || "").toLowerCase().includes(qLow));
      // Location filter: match against the full locations array
      const locs = Array.isArray(l.locations) && l.locations.length ? l.locations : l.location ? [l.location] : [];
      const locMatch = !locFilter || locs.includes(locFilter);
      return match && (catFilter === "All" || l.category === catFilter) && locMatch;
    })
    .sort((a, b) => (a.name || "").localeCompare(b.name || ""));

  return (
    <div style={{ padding: "20px 16px 90px", maxWidth: 1000, margin: "0 auto", width: "100%" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 20, flexWrap: "wrap", gap: 12 }}>
        <div>
          <div style={{ color: C.goldDark, fontSize: 9, letterSpacing: 4, marginBottom: 4 }}>DIRECTORY</div>
          <h2 style={{ color: C.charcoal, margin: 0, fontSize: 22, fontFamily: "Georgia, serif", fontWeight: "normal" }}>
            Lenders <span style={{ color: "#bbb", fontSize: 16 }}>({lenders.length})</span>
          </h2>
        </div>
        {onAdd && (
          <button onClick={onAdd} className="btn-transition" style={{
            padding: "12px 20px", background: C.charcoal, color: C.gold,
            border: "none", borderRadius: 12, cursor: "pointer", fontSize: 12, letterSpacing: 2,
            display: "flex", alignItems: "center", gap: 8,
          }}>
            <span style={{ fontSize: 18 }}>+</span> ADD LENDER
          </button>
        )}
      </div>
      <div style={{ background: "white", border: `1px solid ${C.ivoryDark}`, borderRadius: 14, padding: "16px", marginBottom: 20 }}>
        <input type="text" placeholder="🔍  Search by name, email, phone, rate, notes…"
          value={q} onChange={e => setQ(e.target.value)}
          style={{ ...inputStyle, marginBottom: 10, fontSize: 13 }}
        />
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <select value={catFilter} onChange={e => setCat(e.target.value)}
            style={{ flex: 1, minWidth: 130, padding: "9px 12px", background: C.bg, border: `1.5px solid ${C.ivoryDark}`, borderRadius: 8, fontSize: 12, cursor: "pointer" }}>
            <option value="All">All Categories</option>
            {CATEGORIES.map(c => <option key={c}>{c}</option>)}
          </select>
          <select value={locFilter} onChange={e => setLoc(e.target.value)}
            style={{ flex: 1, minWidth: 130, padding: "9px 12px", background: C.bg, border: `1.5px solid ${C.ivoryDark}`, borderRadius: 8, fontSize: 12, cursor: "pointer" }}>
            <option value="">All Locations</option>
            {allLocs.map(l => <option key={l} value={l}>{l}</option>)}
          </select>
        </div>
      </div>
      <div style={{ color: "#aaa", fontSize: 11, marginBottom: 12 }}>{results.length} result{results.length !== 1 ? "s" : ""}</div>
      {results.length === 0
        ? <div style={{ textAlign: "center", padding: "50px 0", color: "#bbb", fontSize: 14 }}>
            No lenders found. {onAdd && <span style={{ color: C.goldDark, cursor: "pointer" }} onClick={onAdd}>Add one →</span>}
          </div>
        : results.map(l => <LenderCard key={l.id} lender={l} onEdit={onEdit} onDelete={onDelete} />)
      }
    </div>
  );
}

// ─────────────────────────────────────────────────────────────
// LOCATION MULTI-SELECT — type-to-search existing, create new,
// multi-pick, carry-over text. Used by LenderForm.
// ─────────────────────────────────────────────────────────────
function LocationMultiSelect({ selected = [], onChange, allLenders = [] }) {
  const [inputVal, setInputVal] = useState("");
  const [focused, setFocused]   = useState(false);
  const wrapRef = useRef(null);

  // Build unique location list from all existing lenders (dynamic, not hardcoded)
  const allLocs = [...new Set(
    allLenders.flatMap(l => Array.isArray(l.locations) && l.locations.length ? l.locations : l.location ? [l.location] : [])
  )].filter(Boolean).sort();

  const trimmed = inputVal.trim();
  const suggestions = allLocs.filter(loc =>
    loc.toLowerCase().includes(trimmed.toLowerCase()) && !selected.includes(loc)
  );
  const showCreate = trimmed && !allLocs.some(l => l.toLowerCase() === trimmed.toLowerCase()) && !selected.includes(trimmed);
  const showDropdown = focused && (suggestions.length > 0 || showCreate);

  const add = val => {
    const v = val.trim();
    if (v && !selected.includes(v)) onChange([...selected, v]);
    setInputVal("");
  };
  const remove = loc => onChange(selected.filter(l => l !== loc));

  // Close on outside click
  useEffect(() => {
    const handler = e => { if (wrapRef.current && !wrapRef.current.contains(e.target)) setFocused(false); };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  return (
    <div style={{ gridColumn: "1/-1" }} ref={wrapRef}>
      <div style={fieldLabel}>LOCATION / STATE(S)</div>

      {/* Selected tags */}
      {selected.length > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
          {selected.map(loc => (
            <span key={loc} style={{
              display: "inline-flex", alignItems: "center", gap: 5,
              padding: "4px 10px 4px 12px", background: `${C.goldDark}18`,
              border: `1px solid ${C.goldDark}55`, borderRadius: 20,
              fontSize: 12, color: C.charcoal, fontFamily: "Georgia, serif",
            }}>
              {loc}
              <button onClick={() => remove(loc)} style={{
                background: "none", border: "none", cursor: "pointer",
                color: C.danger, fontSize: 14, lineHeight: 1, padding: "0 2px",
              }}>×</button>
            </span>
          ))}
        </div>
      )}

      {/* Input + dropdown */}
      <div style={{ position: "relative" }}>
        <input
          type="text"
          placeholder={selected.length ? "Add another state…" : "Type to search or create a location…"}
          value={inputVal}
          onChange={e => { setInputVal(e.target.value); setFocused(true); }}
          onFocus={() => setFocused(true)}
          onKeyDown={e => {
            if ((e.key === "Enter" || e.key === ",") && trimmed) { e.preventDefault(); add(trimmed); }
            if (e.key === "Backspace" && !inputVal && selected.length) remove(selected[selected.length - 1]);
          }}
          style={{ ...inputStyle, paddingRight: 36 }}
        />
        {inputVal && (
          <button onClick={() => setInputVal("")} style={{
            position: "absolute", right: 10, top: "50%", transform: "translateY(-50%)",
            background: "none", border: "none", color: "#aaa", fontSize: 16, cursor: "pointer", lineHeight: 1,
          }}>×</button>
        )}
        {showDropdown && (
          <div style={{
            position: "absolute", top: "calc(100% + 4px)", left: 0, right: 0,
            background: "white", border: `1.5px solid ${C.goldDark}88`, borderRadius: 10,
            boxShadow: "0 8px 24px rgba(0,0,0,0.14)", zIndex: 9999, overflow: "hidden",
          }}>
            {suggestions.map(loc => (
              <button key={loc} onMouseDown={e => { e.preventDefault(); add(loc); }}
                style={{
                  display: "block", width: "100%", padding: "11px 14px", background: "none",
                  border: "none", borderBottom: `1px solid ${C.ivory}`, cursor: "pointer",
                  fontSize: 13, color: C.charcoal, textAlign: "left", fontFamily: "Georgia, serif",
                }}
                onMouseEnter={e => e.currentTarget.style.background = C.bg}
                onMouseLeave={e => e.currentTarget.style.background = "none"}
              >
                📍 {loc}
              </button>
            ))}
            {showCreate && (
              <button onMouseDown={e => { e.preventDefault(); add(trimmed); }}
                style={{
                  display: "block", width: "100%", padding: "11px 14px", background: `${C.goldDark}0A`,
                  border: "none", cursor: "pointer",
                  fontSize: 13, color: C.goldDark, textAlign: "left", fontFamily: "Georgia, serif",
                  fontStyle: "italic",
                }}
                onMouseEnter={e => e.currentTarget.style.background = `${C.goldDark}18`}
                onMouseLeave={e => e.currentTarget.style.background = `${C.goldDark}0A`}
              >
                ＋ Create "{trimmed}" as a new location
              </button>
            )}
          </div>
        )}
      </div>
      <div style={{ fontSize: 10, color: "#aaa", marginTop: 5 }}>
        Press Enter or comma to add · Backspace to remove last
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────
// LENDER FORM
// ─────────────────────────────────────────────────────────────
function LenderForm({ initial, defaultCategory, defaultLocation, onSave, onCancel, currentUser, allLenders = [] }) {
  const initCategory = initial?.category || defaultCategory || "Permanent";
  const [form, setForm] = useState(initial ? {
    ...initial,
    loanOfficer: initial.loanOfficer || "",
    locations: Array.isArray(initial.locations) && initial.locations.length ? initial.locations : initial.location ? [initial.location] : [],
    emails: initial.emails || [],
    phones: initial.phones || [],
    assistantName: initial.assistantName || "",
    assistantPhones: initial.assistantPhones || [],
    assistantEmails: initial.assistantEmails || [],
    termsFileData: initial.termsFileData || null,
    termsFileName: initial.termsFileName || "",
  } : {
    category: initCategory,
    location: "", locations: defaultLocation && defaultLocation !== "All Locations" ? [defaultLocation] : [],
    address: "", city: "",
    name: "", loanOfficer: "", email: "", emails: [], phones: [],
    assistantName: "", assistantPhones: [], assistantEmails: [],
    lenderType: getLenderTypes(initCategory)[0],
    termsFileName: "",
    termsFileData: null,
    notes: "", rate: "", minLoan: "", maxLoan: "",
    createdBy: currentUser?.name || "",
  });
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));

  // When category changes, reset lenderType to first valid option for new category
  const handleCategoryChange = newCat => {
    const types = getLenderTypes(newCat);
    setForm(f => ({ ...f, category: newCat, lenderType: types[0] }));
  };

  const availableTypes = getLenderTypes(form.category);

  return (
    <div style={{ padding: "20px 16px 90px", maxWidth: 700, margin: "0 auto", width: "100%" }}>
      <h2 style={{ color: C.charcoal, margin: "0 0 24px", fontSize: 22, fontFamily: "Georgia, serif", fontWeight: "normal" }}>
        {initial ? "Edit Lender" : "Add New Lender"}
      </h2>
      <div style={{ background: "white", border: `1px solid ${C.ivoryDark}`, borderRadius: 14, padding: "24px 20px" }}>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14 }}>
          <FormField label="Bank / Institution Name" value={form.name} onChange={v => set("name", v)} required span2 />
          <FormField label="Loan Officer" value={form.loanOfficer} onChange={v => set("loanOfficer", v)} span2 />
          <FormField label="Email" type="email" value={form.email} onChange={v => set("email", v)} />
          <FormField label="City" value={form.city} onChange={v => set("city", v)} />

          <MultiPhoneField phones={form.phones} onChange={v => set("phones", v)} />
          <MultiEmailField emails={form.emails} onChange={v => set("emails", v)} />

          {/* Assistant contact — same multi phone/email pattern as the main lender contact */}
          <div style={{ gridColumn: "1/-1", borderTop: `1px dashed ${C.ivoryDark}`, paddingTop: 16, marginTop: 4 }}>
            <div style={{ fontSize: 10, fontWeight: "bold", color: C.goldDark, letterSpacing: 2, marginBottom: 12 }}>ASSISTANT CONTACT (OPTIONAL)</div>
          </div>
          <FormField label="Assistant Name" value={form.assistantName} onChange={v => set("assistantName", v)} span2 />
          <MultiPhoneField label="ASSISTANT PHONE NUMBERS" phones={form.assistantPhones} onChange={v => set("assistantPhones", v)} />
          <MultiEmailField label="ASSISTANT EMAIL ADDRESSES" emails={form.assistantEmails} onChange={v => set("assistantEmails", v)} />

          {/* Category first — drives lender type dropdown */}
          <div>
            <div style={fieldLabel}>CATEGORY <span style={{ color: C.danger }}>*</span></div>
            <select value={form.category} onChange={e => handleCategoryChange(e.target.value)}
              style={{ ...inputStyle, cursor: "pointer", appearance: "none",
                backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='8' viewBox='0 0 12 8'%3E%3Cpath d='M1 1l5 5 5-5' stroke='%23888' stroke-width='1.5' fill='none'/%3E%3C/svg%3E")`,
                backgroundRepeat: "no-repeat", backgroundPosition: "right 14px center" }}>
              {CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>

          {/* Conditional Lender Type — filtered by selected category */}
          <div>
            <div style={fieldLabel}>
              LENDER TYPE
              <span style={{ marginLeft: 6, fontSize: 9, color: C.goldDark, letterSpacing: 1 }}>
                ↳ {form.category}
              </span>
            </div>
            <select value={form.lenderType} onChange={e => set("lenderType", e.target.value)}
              style={{ ...inputStyle, cursor: "pointer", appearance: "none",
                backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='8' viewBox='0 0 12 8'%3E%3Cpath d='M1 1l5 5 5-5' stroke='%23888' stroke-width='1.5' fill='none'/%3E%3C/svg%3E")`,
                backgroundRepeat: "no-repeat", backgroundPosition: "right 14px center",
                border: `1.5px solid ${C.goldDark}66`,
                background: `${C.goldDark}08`,
              }}>
              {availableTypes.map(t => <option key={t} value={t}>{t}</option>)}
            </select>
          </div>

          <LocationMultiSelect selected={form.locations} onChange={v => set("locations", v)} allLenders={allLenders} />
          <AddressField label="Address" value={form.address || ""} onChange={v => set("address", v)} span2 />
          {/* Interest Rate — appends % as user types, stores raw number */}
          <div>
            <div style={fieldLabel}>INTEREST RATE (%)</div>
            <div style={{ position: "relative" }}>
              <input
                type="text"
                inputMode="decimal"
                placeholder="e.g. 6.5%"
                value={form.rate === "" ? "" : `${form.rate}%`}
                onChange={e => {
                  const raw = e.target.value.replace(/%/g, "").replace(/[^0-9.]/g, "");
                  // prevent more than one decimal point
                  const parts = raw.split(".");
                  const clean = parts.length > 2 ? parts[0] + "." + parts.slice(1).join("") : raw;
                  set("rate", clean);
                }}
                onBlur={e => {
                  // clean up trailing dot on blur  e.g. "6." → "6"
                  set("rate", String(form.rate).replace(/\.$/, ""));
                }}
                style={{ ...inputStyle, paddingRight: 32 }}
              />
            </div>
          </div>

          {/* Min Loan — space-separated thousands, $ prefix */}
          <div>
            <div style={fieldLabel}>MIN LOAN ($)</div>
            <input
              type="text"
              inputMode="numeric"
              placeholder="$0"
              value={form.minLoan === "" ? "" : "$" + String(parseInt(String(form.minLoan).replace(/[^0-9]/g, "")) || "").replace(/\B(?=(\d{3})+(?!\d))/g, " ")}
              onChange={e => {
                const digits = e.target.value.replace(/[^0-9]/g, "");
                set("minLoan", digits);
              }}
              style={inputStyle}
            />
          </div>

          {/* Max Loan — space-separated thousands, $ prefix */}
          <div>
            <div style={fieldLabel}>MAX LOAN ($)</div>
            <input
              type="text"
              inputMode="numeric"
              placeholder="$0"
              value={form.maxLoan === "" ? "" : "$" + String(parseInt(String(form.maxLoan).replace(/[^0-9]/g, "")) || "").replace(/\B(?=(\d{3})+(?!\d))/g, " ")}
              onChange={e => {
                const digits = e.target.value.replace(/[^0-9]/g, "");
                set("maxLoan", digits);
              }}
              style={inputStyle}
            />
          </div>

          {/* Enhanced Terms & Conditions with view/download */}
          <TermsFileField
            label="Terms & Conditions (PDF / Image)"
            fileName={form.termsFileName}
            fileData={form.termsFileData}
            onChange={f => setForm(prev => ({ ...prev, termsFileName: f ? f.name : "", termsFileData: f ? f.data : null }))}
            span2
          />

          {/* Created By — auto-filled, read-only for new lenders */}
          <div style={{ gridColumn: "1/-1" }}>
            <div style={fieldLabel}>CREATED BY</div>
            <div style={{
              ...inputStyle,
              background: "#f8f6f2",
              color: "#888",
              display: "flex", alignItems: "center", gap: 8,
              cursor: "default",
            }}>
              <span style={{ fontSize: 14 }}>👤</span>
              <span style={{ fontSize: 13 }}>{form.createdBy || "—"}</span>
              {!initial && <span style={{ marginLeft: "auto", fontSize: 10, color: "#bbb", letterSpacing: 1 }}>AUTO-FILLED</span>}
            </div>
          </div>

          <FormField label="Notes" value={form.notes} onChange={v => set("notes", v)} textarea span2 />
        </div>
        <div style={{ display: "flex", gap: 10, marginTop: 24 }}>
          <button onClick={onCancel} className="btn-transition" style={{ flex: 1, padding: "13px", background: "white", border: `1.5px solid ${C.ivoryDark}`, borderRadius: 12, cursor: "pointer", fontSize: 13, color: C.charcoal }}>Cancel</button>
          <button onClick={() => {
            if (!form.name) { alert("Bank / Institution name required."); return; }
            onSave({ ...form, rate: parseFloat(form.rate) || 0, minLoan: parseInt(form.minLoan) || 0, maxLoan: parseInt(form.maxLoan) || 0, locations: form.locations || [], location: (form.locations || [])[0] || form.location || "" });
          }} className="btn-transition" style={{ flex: 2, padding: "13px", background: C.goldDark, color: "white", border: "none", borderRadius: 12, cursor: "pointer", fontSize: 13, fontWeight: "bold", letterSpacing: 1 }}>
            {initial ? "SAVE CHANGES" : "ADD LENDER"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────
// WORKERS VIEW — Deal performance by "Created By" field
// ─────────────────────────────────────────────────────────────
function WorkersView({ deals, workers, onPayDeal, onPayAllDeals }) {
  const [dateFilter, setDateFilter] = useState("all");
  const [customFrom,  setCustomFrom]  = useState("");
  const [customTo,    setCustomTo]    = useState("");
  const [expandedWorker, setExpandedWorker] = useState(null);
  const [confirmPayAll, setConfirmPayAll] = useState(null); // { workerName, amount, dealIds }
  const [confirmPayJob, setConfirmPayJob] = useState(null); // { dealId, amount, workerName }

  const today = new Date();
  const toDateStr = d => d.toISOString().slice(0, 10);

  const filterDeal = d => {
    const created = d.createdAt || "";
    if (!created) return true;
    if (dateFilter === "today") return created === toDateStr(today);
    if (dateFilter === "7days") {
      const from = new Date(today); from.setDate(from.getDate()-6);
      return created >= toDateStr(from);
    }
    if (dateFilter === "30days") {
      const from = new Date(today); from.setDate(from.getDate()-29);
      return created >= toDateStr(from);
    }
    if (dateFilter === "custom") {
      if (customFrom && created < customFrom) return false;
      if (customTo && created > customTo) return false;
      return true;
    }
    return true;
  };

  const filteredDeals = deals.filter(filterDeal);
  const totalFiltered = filteredDeals.length;

  // Group by createdBy
  const workerNames = [...new Set([
    ...workers.map(w=>w.name),
    ...deals.map(d=>d.createdBy).filter(Boolean),
  ])].filter(Boolean);

  const stats = workerNames.map(name => {
    const worker = workers.find(wk=>wk.name===name);
    const commPct = parseFloat(worker?.commission) || 0;
    const workerDeals = filteredDeals.filter(d=>(d.createdBy||"")===name);
    const totalValue  = workerDeals.reduce((s,d)=>s+(d.value||0),0);
    const pct = totalFiltered>0 ? Math.round((workerDeals.length/totalFiltered)*100) : 0;
    const stageBreakdown = DEAL_STAGES.map(s=>({
      ...s, count: workerDeals.filter(d=>d.dealStage===s.id).length,
    })).filter(s=>s.count>0);

    // Commission per deal = paymentAmount * commPct / 100
    const dealsWithComm = workerDeals.map(d => {
      const commEarned = commPct ? Math.round((d.paymentAmount||0) * commPct / 100) : 0;
      const isPaid = !!(d.paidWorkers && d.paidWorkers[name]);
      return { ...d, commEarned, isPaid };
    });
    const totalCommEarned = dealsWithComm.reduce((s,d)=>s+d.commEarned,0);
    const totalCommPaid   = dealsWithComm.filter(d=>d.isPaid).reduce((s,d)=>s+d.commEarned,0);
    const totalCommOwed   = totalCommEarned - totalCommPaid;
    const unpaidDeals     = dealsWithComm.filter(d=>!d.isPaid && d.commEarned>0);

    return { name, count:workerDeals.length, totalValue, pct, stageBreakdown, commPct, totalCommEarned, totalCommPaid, totalCommOwed, unpaidDeals, dealsWithComm };
  }).sort((a,b)=>b.count-a.count);

  const dateFilterOptions = [
    { value:"all",    label:"All Time"     },
    { value:"today",  label:"Today"        },
    { value:"7days",  label:"Last 7 Days"  },
    { value:"30days", label:"Last 30 Days" },
    { value:"custom", label:"Custom Range" },
  ];

  return (
    <div style={{ padding:"20px 16px 40px", maxWidth:860, margin:"0 auto", width:"100%" }}>
      <div style={{ color:C.goldDark, fontSize:9, letterSpacing:4, marginBottom:4 }}>PERFORMANCE</div>
      <h2 style={{ margin:"0 0 20px", fontSize:22, fontFamily:"Georgia, serif", fontWeight:"normal", color:C.charcoal }}>
        Workers <span style={{ color:"#bbb", fontSize:16 }}>({workers.length})</span>
      </h2>

      {/* Date filter */}
      <div style={{ background:"white", borderRadius:14, padding:"14px", marginBottom:20, border:`1px solid ${C.ivoryDark}` }}>
        <div style={{ fontSize:9, color:"#aaa", letterSpacing:2, marginBottom:10 }}>DATE FILTER</div>
        <div style={{ display:"flex", gap:8, flexWrap:"wrap" }}>
          {dateFilterOptions.map(opt=>(
            <button key={opt.value} onClick={()=>setDateFilter(opt.value)} className="btn-transition"
              style={{ padding:"7px 14px", borderRadius:20, cursor:"pointer", fontSize:11, border:`1px solid ${C.ivoryDark}`,
                background:dateFilter===opt.value?C.goldDark:C.bg, color:dateFilter===opt.value?"white":C.charcoal, fontWeight:dateFilter===opt.value?"bold":"normal" }}>
              {opt.label}
            </button>
          ))}
        </div>
        {dateFilter==="custom" && (
          <div style={{ display:"flex", gap:10, marginTop:12, alignItems:"center", flexWrap:"wrap" }}>
            <div>
              <div style={fieldLabel}>FROM</div>
              <input type="date" value={customFrom} onChange={e=>setCustomFrom(e.target.value)} style={{...inputStyle, width:"auto"}} />
            </div>
            <div>
              <div style={fieldLabel}>TO</div>
              <input type="date" value={customTo} onChange={e=>setCustomTo(e.target.value)} style={{...inputStyle, width:"auto"}} />
            </div>
          </div>
        )}
        <div style={{ marginTop:10, fontSize:11, color:"#aaa" }}>{totalFiltered} deal{totalFiltered!==1?"s":""} in selected period</div>
      </div>

      {/* Worker cards */}
      {stats.length===0 ? (
        <div style={{ textAlign:"center", padding:"50px 0", color:"#bbb", fontSize:13 }}>No worker data found.</div>
      ) : stats.map((w,i) => (
        <div key={w.name} className="card-hover" style={{
          background:"white", border:`1px solid ${C.ivoryDark}`,
          borderLeft:`4px solid ${C.goldDark}`, borderRadius:14,
          padding:"18px", marginBottom:12,
          boxShadow:"0 1px 4px rgba(0,0,0,0.05)",
        }}>
          <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", gap:12, marginBottom:14, flexWrap:"wrap" }}>
            <div style={{ display:"flex", alignItems:"center", gap:12 }}>
              <div style={{
                width:44, height:44, borderRadius:"50%", flexShrink:0,
                background:`${C.goldDark}22`, display:"flex", alignItems:"center",
                justifyContent:"center", fontSize:17, color:C.goldDark, fontWeight:"bold",
              }}>
                {w.name.charAt(0).toUpperCase()}
              </div>
              <div>
                <div style={{ fontWeight:"bold", fontSize:15, fontFamily:"Georgia, serif", color:C.charcoal }}>{w.name}</div>
                <div style={{ fontSize:10, color:"#aaa", marginTop:2, display:"flex", alignItems:"center", gap:8 }}>
                  <span>{w.count} deal{w.count!==1?"s":""} · {w.pct}% of pipeline</span>
                  {w.commPct ? <span style={{ padding:"2px 8px", borderRadius:8, background:`${C.warning}18`, color:C.warning, fontSize:9, fontWeight:"bold", border:`1px solid ${C.warning}33` }}>{w.commPct}% Commission</span> : null}
                </div>
              </div>
            </div>
            <div style={{ display:"flex", gap:16, flexWrap:"wrap", alignItems:"center" }}>
              <div style={{ textAlign:"right" }}>
                <div style={{ fontSize:8, color:"#aaa", letterSpacing:1.5 }}>TOTAL VALUE</div>
                <div style={{ fontSize:15, fontWeight:"bold", fontFamily:"Georgia, serif", color:C.goldDark }}>{fmt$(w.totalValue)}</div>
              </div>
              {w.commPct ? (
                <>
                  <div style={{ textAlign:"right" }}>
                    <div style={{ fontSize:8, color:"#aaa", letterSpacing:1.5 }}>COMM. EARNED</div>
                    <div style={{ fontSize:15, fontWeight:"bold", fontFamily:"Georgia, serif", color:C.success }}>{fmt$(w.totalCommEarned)}</div>
                  </div>
                  <div style={{ textAlign:"right" }}>
                    <div style={{ fontSize:8, color:"#aaa", letterSpacing:1.5 }}>COMM. PAID</div>
                    <div style={{ fontSize:15, fontWeight:"bold", fontFamily:"Georgia, serif", color:"#6B7280" }}>{fmt$(w.totalCommPaid)}</div>
                  </div>
                  <div style={{ textAlign:"right" }}>
                    <div style={{ fontSize:8, color:"#aaa", letterSpacing:1.5 }}>COMM. OWED</div>
                    <div style={{ fontSize:15, fontWeight:"bold", fontFamily:"Georgia, serif", color:w.totalCommOwed>0?C.danger:"#6B7280" }}>{fmt$(w.totalCommOwed)}</div>
                  </div>
                </>
              ) : null}
            </div>
          </div>

          {/* % bar */}
          <div style={{ marginBottom:12 }}>
            <div style={{ display:"flex", justifyContent:"space-between", marginBottom:4 }}>
              <span style={{ fontSize:9, color:"#aaa", letterSpacing:1 }}>SHARE OF DEALS</span>
              <span style={{ fontSize:9, color:C.goldDark, fontWeight:"bold" }}>{w.pct}%</span>
            </div>
            <div style={{ height:6, background:"#F3F4F6", borderRadius:3 }}>
              <div style={{ height:"100%", width:`${w.pct}%`, background:C.goldDark, borderRadius:3, transition:"width 0.5s" }} />
            </div>
          </div>

          {/* Stage breakdown */}
          {w.stageBreakdown.length>0 && (
            <div style={{ display:"flex", gap:6, flexWrap:"wrap", marginBottom:12 }}>
              {w.stageBreakdown.map(s=>(
                <span key={s.id} style={{ fontSize:9, padding:"3px 9px", borderRadius:12, border:`1px solid ${s.color}33`, background:s.bg, color:s.color, fontWeight:"bold" }}>
                  {s.icon} {s.label} ({s.count})
                </span>
              ))}
            </div>
          )}

          {/* Commission payment section */}
          {w.commPct > 0 && (
            <div style={{ borderTop:`1px solid ${C.ivory}`, paddingTop:12, marginTop:4 }}>
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:10 }}>
                <div style={{ fontSize:9, color:"#aaa", letterSpacing:2 }}>COMMISSION PAYMENTS</div>
                <div style={{ display:"flex", gap:8, alignItems:"center" }}>
                  {w.unpaidDeals.length>0 && (
                    <button onClick={()=>setConfirmPayAll({ workerName:w.name, amount:w.totalCommOwed, dealIds:w.unpaidDeals.map(d=>d.id) })}
                      className="btn-transition" style={{
                        padding:"7px 14px", background:C.success, color:"white", border:"none",
                        borderRadius:8, cursor:"pointer", fontSize:11, fontWeight:"bold", letterSpacing:0.5,
                        display:"flex", alignItems:"center", gap:5,
                      }}>
                      💳 Pay All ({fmt$(w.totalCommOwed)})
                    </button>
                  )}
                  <button onClick={()=>setExpandedWorker(expandedWorker===w.name?null:w.name)}
                    className="btn-transition" style={{
                      padding:"7px 12px", background:C.bg, color:C.charcoal, border:`1px solid ${C.ivoryDark}`,
                      borderRadius:8, cursor:"pointer", fontSize:11,
                    }}>
                    {expandedWorker===w.name?"Hide Jobs ▲":"View Jobs ▼"}
                  </button>
                </div>
              </div>

              {expandedWorker===w.name && (
                <div className="anim-fade-up">
                  {w.dealsWithComm.length===0 ? (
                    <div style={{ fontSize:12, color:"#bbb", textAlign:"center", padding:"16px 0" }}>No deals in this period.</div>
                  ) : w.dealsWithComm.map(d=>(
                    <div key={d.id} style={{
                      display:"flex", alignItems:"center", gap:10, padding:"10px 12px",
                      background:d.isPaid?`${C.success}08`:`${C.danger}04`,
                      border:`1px solid ${d.isPaid?C.success+"33":C.ivoryDark}`,
                      borderRadius:9, marginBottom:6,
                    }}>
                      <div style={{ flex:1, minWidth:0 }}>
                        <div style={{ fontSize:12, fontWeight:"bold", color:C.charcoal, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>{d.address||"No address"}</div>
                        <div style={{ fontSize:10, color:"#aaa", marginTop:2 }}>
                          Fee: {fmt$(d.paymentAmount||0)} · {w.commPct}% = <span style={{ color:C.success, fontWeight:"bold" }}>{fmt$(d.commEarned)}</span>
                          {d.closingDate && <span style={{ marginLeft:8 }}>📅 {d.closingDate}</span>}
                        </div>
                      </div>
                      {d.isPaid ? (
                        <span style={{ fontSize:11, color:C.success, fontWeight:"bold", padding:"5px 10px", background:`${C.success}15`, borderRadius:7, border:`1px solid ${C.success}44`, whiteSpace:"nowrap" }}>
                          ✓ Paid
                        </span>
                      ) : d.commEarned > 0 ? (
                        <button onClick={()=>setConfirmPayJob({ dealId:d.id, amount:d.commEarned, workerName:w.name })}
                          className="btn-transition" style={{
                            padding:"6px 12px", background:C.goldDark, color:"white", border:"none",
                            borderRadius:7, cursor:"pointer", fontSize:11, fontWeight:"bold", whiteSpace:"nowrap",
                          }}>
                          Pay {fmt$(d.commEarned)}
                        </button>
                      ) : (
                        <span style={{ fontSize:10, color:"#bbb", whiteSpace:"nowrap" }}>No comm.</span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      ))}

      {/* Pay single job confirmation */}
      {confirmPayJob && (
        <ConfirmModal
          title="Mark Job as Paid"
          message={`Mark commission of ${fmt$(confirmPayJob.amount)} for this deal as paid to ${confirmPayJob.workerName}?`}
          confirmLabel="Confirm Payment"
          onConfirm={()=>{ onPayDeal(confirmPayJob.dealId, confirmPayJob.workerName); setConfirmPayJob(null); }}
          onCancel={()=>setConfirmPayJob(null)}
        />
      )}

      {/* Pay all confirmation */}
      {confirmPayAll && (
        <ConfirmModal
          title="Pay All Outstanding Commission"
          message={`Mark all outstanding commission (${fmt$(confirmPayAll.amount)}) as paid to ${confirmPayAll.workerName}? This covers ${confirmPayAll.dealIds.length} unpaid deal${confirmPayAll.dealIds.length!==1?"s":""}.`}
          confirmLabel="Confirm Payment"
          onConfirm={()=>{ onPayAllDeals(confirmPayAll.dealIds, confirmPayAll.workerName); setConfirmPayAll(null); }}
          onCancel={()=>setConfirmPayAll(null)}
        />
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────
// SETTINGS VIEW — Worker Management (Manager only)
// ─────────────────────────────────────────────────────────────

// Role description helper — used in both Add form and Edit modal
function RoleDescription({ role }) {
  const desc =
    role === "manager"
      ? "✦ Manager — Full access: Dashboard, financial data, lenders, clients, settings & worker management."
      : role === "associate_broker"
      ? "✦ Associate Broker — Restricted access: Lenders section only. Cannot view Contacts, Deals, Dashboard, or admin pages."
      : "✦ Regular Worker — Restricted access: Can view, add & manage Lenders and Clients only. No Dashboard or admin access.";
  return (
    <div style={{ marginTop: 14, background: C.bg, borderRadius: 10, padding: "12px 14px", fontSize: 12, color: "#777", lineHeight: 1.7 }}>
      {desc}
    </div>
  );
}

// Edit Worker Modal — inline bottom sheet
function EditWorkerModal({ worker, onSave, onCancel }) {
  const [form, setForm]         = useState({ ...worker });
  const [showPass, setShowPass] = useState(false);
  const setF = (k, v) => setForm(f => ({ ...f, [k]: v }));

  const handleSave = () => {
    if (!form.name.trim())     { alert("Name is required."); return; }
    if (!form.email.trim())    { alert("Email is required."); return; }
    onSave(form);
  };

  return (
    <Modal onClose={onCancel} maxWidth={520}>
      <div style={{ padding: "24px 20px 36px" }}>
        {/* Handle */}
        <div style={{ width: 36, height: 4, background: C.ivoryDark, borderRadius: 2, margin: "0 auto 20px" }} />

        {/* Header */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 22 }}>
          <div>
            <div style={{ fontSize: 9, color: C.goldDark, letterSpacing: 3, marginBottom: 4 }}>EDIT TEAM MEMBER</div>
            <h2 style={{ margin: 0, fontSize: 19, fontFamily: "Georgia, serif", fontWeight: "normal", color: C.charcoal }}>
              {worker.name}
            </h2>
          </div>
          <button onClick={onCancel}
            style={{ background: "none", border: "none", fontSize: 22, cursor: "pointer", color: "#aaa", lineHeight: 1, padding: "2px 6px" }}>
            ×
          </button>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14 }}>
          {/* Full Name */}
          <div style={{ gridColumn: "1/-1" }}>
            <div style={fieldLabel}>FULL NAME <span style={{ color: C.danger }}>*</span></div>
            <input
              value={form.name}
              onChange={e => setF("name", e.target.value)}
              style={inputStyle}
            />
          </div>

          {/* Email */}
          <div style={{ gridColumn: "1/-1" }}>
            <div style={fieldLabel}>EMAIL ADDRESS <span style={{ color: C.danger }}>*</span></div>
            <input
              type="email"
              value={form.email}
              onChange={e => setF("email", e.target.value)}
              style={inputStyle}
            />
          </div>

          {/* Password */}
          <div style={{ gridColumn: "1/-1" }}>
            <div style={fieldLabel}>NEW PASSWORD <span style={{ color: "#999", fontSize: 9 }}>(leave blank to keep the current one)</span></div>
            <div style={{ position: "relative" }}>
              <input
                type={showPass ? "text" : "password"}
                value={form.password}
                onChange={e => setF("password", e.target.value)}
                style={{ ...inputStyle, paddingRight: 44 }}
              />
              <button type="button" onClick={() => setShowPass(v => !v)}
                style={{ position: "absolute", right: 12, top: "50%", transform: "translateY(-50%)", background: "none", border: "none", cursor: "pointer", color: "#aaa", padding: 0, display: "flex", alignItems: "center" }}>
                <EyeIcon open={showPass} />
              </button>
            </div>
          </div>

          {/* Role */}
          <div>
            <div style={fieldLabel}>ROLE</div>
            <select
              value={form.role}
              onChange={e => setF("role", e.target.value)}
              style={{
                ...inputStyle, cursor: "pointer", appearance: "none",
                backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='8' viewBox='0 0 12 8'%3E%3Cpath d='M1 1l5 5 5-5' stroke='%23888' stroke-width='1.5' fill='none'/%3E%3C/svg%3E")`,
                backgroundRepeat: "no-repeat", backgroundPosition: "right 14px center",
              }}
            >
              <option value="worker">Regular Worker</option>
              <option value="associate_broker">Associate Broker</option>
              <option value="manager">Manager</option>
            </select>
          </div>

          {/* Commission */}
          <div>
            <div style={fieldLabel}>COMMISSION %</div>
            <div style={{ position: "relative" }}>
              <input
                type="number"
                min="0"
                max="100"
                step="0.1"
                value={form.commission}
                onChange={e => setF("commission", e.target.value)}
                placeholder="e.g. 1, 2, 2.5"
                style={{ ...inputStyle, paddingRight: 36 }}
              />
              <span style={{ position: "absolute", right: 14, top: "50%", transform: "translateY(-50%)", color: "#aaa", fontSize: 14, pointerEvents: "none" }}>%</span>
            </div>
          </div>
          <SecurityFields form={form} setF={setF} />
        </div>

        <RoleDescription role={form.role} />

        {/* Actions */}
        <div style={{ display: "flex", gap: 10, marginTop: 22 }}>
          <button onClick={onCancel} className="btn-transition"
            style={{ flex: 1, padding: "13px", background: "white", border: `1.5px solid ${C.ivoryDark}`, borderRadius: 12, cursor: "pointer", fontSize: 13, color: C.charcoal }}>
            Cancel
          </button>
          <button onClick={handleSave} className="btn-transition"
            style={{ flex: 2, padding: "13px", background: C.goldDark, color: "white", border: "none", borderRadius: 12, cursor: "pointer", fontSize: 13, fontWeight: "bold", letterSpacing: 1 }}>
            SAVE CHANGES
          </button>
        </div>
      </div>
    </Modal>
  );
}

// Individual worker row — uses shared ThreeDotMenu

function SecurityFields({ form, setF }) {
  return (
    <>
      <div>
        <div style={fieldLabel}>PHONE NUMBER <span style={{ color: "#999", fontSize: 9 }}>(optional)</span></div>
        <input type="tel" value={form.phone || ""} onChange={e => setF("phone", e.target.value)}
          placeholder="e.g. 917-555-0100" style={inputStyle} />
      </div>
      <div>
        <div style={fieldLabel}>SIGN-IN SECURITY</div>
        <select value={form.two_step || "email"} onChange={e => setF("two_step", e.target.value)}
          style={{ ...inputStyle, cursor: "pointer" }}>
          <option value="off">Off (not recommended)</option>
          <option value="email">Every time they sign in (code by email)</option>
          <option value="first">Only the first time on each device</option>
          <option value="sms" disabled>Text message (SMS) – coming soon</option>
        </select>
      </div>
    </>
  );
}

function WorkerRow({ w, onEdit, onDelete }) {
  const avatarBg    = w.role === "manager" ? `${C.goldDark}22` : w.role === "associate_broker" ? `${C.info}22` : "#F3F4F6";
  const avatarColor = w.role === "manager" ? C.goldDark       : w.role === "associate_broker" ? C.info       : "#6B7280";
  const badgeBg     = w.role === "manager" ? `${C.goldDark}18` : w.role === "associate_broker" ? `${C.info}18` : "#F3F4F6";
  const badgeColor  = w.role === "manager" ? C.goldDark        : w.role === "associate_broker" ? C.info        : "#6B7280";
  const badgeBorder = w.role === "manager" ? `${C.goldDark}44` : w.role === "associate_broker" ? `${C.info}44` : "#E5E7EB";
  const badgeLabel  = w.role === "manager" ? "MANAGER"         : w.role === "associate_broker" ? "ASSOC. BROKER" : "WORKER";

  return (
    <div style={{
      display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12,
      padding: "12px 0", borderBottom: `1px solid ${C.ivory}`,
    }}>
      {/* Avatar + name/email */}
      <div style={{ display: "flex", alignItems: "center", gap: 12, flex: 1, minWidth: 0 }}>
        <div style={{
          width: 38, height: 38, borderRadius: "50%", flexShrink: 0,
          background: avatarBg, display: "flex", alignItems: "center",
          justifyContent: "center", fontSize: 15, color: avatarColor, fontWeight: "bold",
        }}>
          {w.name.charAt(0).toUpperCase()}
        </div>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: "bold", color: C.charcoal, fontSize: 13, fontFamily: "Georgia, serif", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {w.name}
          </div>
          <div style={{ color: "#999", fontSize: 11, marginTop: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {w.email}
          </div>
          <div style={{ fontSize: 10, marginTop: 2, color: (!w.two_step || w.two_step === "off") ? "#bbb" : C.goldDark }}>
            {(!w.two_step || w.two_step === "off") ? "Two-step sign-in: off" : w.two_step === "first" ? "Two-step sign-in: code on first sign-in per device" : "Two-step sign-in: code every time"}
          </div>
        </div>
      </div>

      {/* Badges + three-dots */}
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
        {/* Role badge — hide on very small screens */}
        <span className="hide-mobile" style={{
          fontSize: 9, letterSpacing: 1, padding: "4px 10px", borderRadius: 10,
          background: badgeBg, color: badgeColor, border: `1px solid ${badgeBorder}`,
          whiteSpace: "nowrap",
        }}>
          {badgeLabel}
        </span>

        {/* Commission badge — hide on very small screens */}
        {w.commission && (
          <span className="hide-mobile" style={{
            fontSize: 9, letterSpacing: 1, padding: "4px 10px", borderRadius: 10,
            background: `${C.warning}18`, color: C.warning, border: `1px solid ${C.warning}44`,
            whiteSpace: "nowrap",
          }}>
            {w.commission}% COMM.
          </span>
        )}

        <ThreeDotMenu items={[
          { icon: "✏️", label: "Edit Profile", onClick: () => onEdit(w) },
          { icon: "🗑", label: "Delete",       onClick: () => onDelete(w), danger: true },
        ]} />
      </div>
    </div>
  );
}

function SettingsView({ workers, onAddWorker, onDeleteWorker, onUpdateWorker }) {
  const blankWorker = { name: "", email: "", password: "", role: "worker", commission: "", phone: "", two_step: "email" };
  const [form,      setForm]      = useState(blankWorker);
  const [showPass,  setShowPass]  = useState(false);
  const [confirmDel, setConfirmDel] = useState(null);   // worker object to delete
  const [editingWorker, setEditingWorker] = useState(null); // worker object being edited
  const setF = (k, v) => setForm(f => ({ ...f, [k]: v }));

  const handleAdd = () => {
    if (!form.name.trim())     { alert("Name is required."); return; }
    if (!form.email.trim())    { alert("Email is required."); return; }
    if (!form.password.trim()) { alert("Password is required."); return; }
    if (workers.find(w => w.email.toLowerCase() === form.email.toLowerCase())) {
      alert("A worker with this email already exists."); return;
    }
    onAddWorker({ ...form, id: crypto.randomUUID() });
    setForm(blankWorker);
  };

  const handleEditSave = updatedWorker => {
    if (onUpdateWorker) onUpdateWorker(updatedWorker);
    setEditingWorker(null);
  };

  return (
    <div style={{ padding: "20px 16px 90px", maxWidth: 700, margin: "0 auto", width: "100%" }}>
      <div style={{ color: C.goldDark, fontSize: 9, letterSpacing: 4, marginBottom: 4 }}>ADMINISTRATION</div>
      <h2 style={{ color: C.charcoal, margin: "0 0 24px", fontSize: 22, fontFamily: "Georgia, serif", fontWeight: "normal" }}>
        Settings & Workers
      </h2>

      {/* ── Add Worker Card ───────────────────────────────── */}
      <div style={{ background: "white", border: `1px solid ${C.ivoryDark}`, borderRadius: 14, padding: "24px 20px", marginBottom: 24 }}>
        <div style={{ fontSize: 9, color: "#aaa", letterSpacing: 3, marginBottom: 16 }}>ADD TEAM MEMBER</div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14 }}>
          <FormField label="Full Name" value={form.name} onChange={v => setF("name", v)} required span2 />
          <FormField label="Email Address" type="email" value={form.email} onChange={v => setF("email", v)} required />

          {/* Password with show/hide toggle */}
          <div>
            <div style={fieldLabel}>PASSWORD <span style={{ color: C.danger }}>*</span></div>
            <div style={{ position: "relative" }}>
              <input
                type={showPass ? "text" : "password"}
                value={form.password}
                onChange={e => setF("password", e.target.value)}
                style={{ ...inputStyle, paddingRight: 44 }}
              />
              <button type="button" onClick={() => setShowPass(v => !v)}
                style={{ position: "absolute", right: 12, top: "50%", transform: "translateY(-50%)", background: "none", border: "none", cursor: "pointer", color: "#aaa", padding: 0, display: "flex", alignItems: "center" }}>
                <EyeIcon open={showPass} />
              </button>
            </div>
          </div>

          {/* Role + Commission */}
          <div style={{ gridColumn: "1/-1", display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14 }}>
            <div>
              <div style={fieldLabel}>ROLE</div>
              <select value={form.role} onChange={e => setF("role", e.target.value)}
                style={{
                  ...inputStyle, cursor: "pointer", appearance: "none",
                  backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='8' viewBox='0 0 12 8'%3E%3Cpath d='M1 1l5 5 5-5' stroke='%23888' stroke-width='1.5' fill='none'/%3E%3C/svg%3E")`,
                  backgroundRepeat: "no-repeat", backgroundPosition: "right 14px center",
                }}>
                <option value="worker">Regular Worker</option>
                <option value="associate_broker">Associate Broker</option>
                <option value="manager">Manager</option>
              </select>
            </div>
            <div>
              <div style={fieldLabel}>COMMISSION PERCENTAGE</div>
              <div style={{ position: "relative" }}>
                <input
                  type="number" min="0" max="100" step="0.1"
                  value={form.commission}
                  onChange={e => setF("commission", e.target.value)}
                  placeholder="e.g. 1, 2, 2.5"
                  style={{ ...inputStyle, paddingRight: 36 }}
                />
                <span style={{ position: "absolute", right: 14, top: "50%", transform: "translateY(-50%)", color: "#aaa", fontSize: 14, pointerEvents: "none" }}>%</span>
              </div>
            </div>
          </div>
          <div style={{ gridColumn: "1/-1", display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14 }}>
            <SecurityFields form={form} setF={setF} />
          </div>
        </div>

        <RoleDescription role={form.role} />

        <button onClick={handleAdd} className="btn-transition" style={{
          marginTop: 18, width: "100%", padding: "13px",
          background: C.charcoal, color: C.gold,
          border: "none", borderRadius: 12,
          cursor: "pointer", fontSize: 12, letterSpacing: 2, fontWeight: "bold",
        }}>
          + ADD WORKER
        </button>
      </div>

      {/* ── Worker List ───────────────────────────────────── */}
      <div style={{ background: "white", border: `1px solid ${C.ivoryDark}`, borderRadius: 14, padding: "20px" }}>
        <div style={{ fontSize: 9, color: "#aaa", letterSpacing: 3, marginBottom: 16 }}>
          TEAM MEMBERS ({workers.length})
        </div>
        {workers.length === 0 ? (
          <div style={{ textAlign: "center", color: "#bbb", padding: "30px 0", fontSize: 13 }}>No workers yet.</div>
        ) : (
          workers.map(w => (
            <WorkerRow
              key={w.id}
              w={w}
              onEdit={worker => setEditingWorker(worker)}
              onDelete={worker => setConfirmDel(worker)}
            />
          ))
        )}
      </div>

      {/* ── Edit Modal ────────────────────────────────────── */}
      {editingWorker && (
        <EditWorkerModal
          worker={editingWorker}
          onSave={handleEditSave}
          onCancel={() => setEditingWorker(null)}
        />
      )}

      {/* ── Delete Confirmation ───────────────────────────── */}
      {confirmDel && (
        <ConfirmModal
          title="Remove Worker"
          message={`Are you sure you want to remove "${confirmDel.name}" from the team? They will no longer be able to log in.`}
          confirmLabel="Yes, Remove"
          danger
          onConfirm={() => { onDeleteWorker(confirmDel.id); setConfirmDel(null); }}
          onCancel={() => setConfirmDel(null)}
        />
      )}
    </div>
  );
}


// ─────────────────────────────────────────────────────────────
// MULTI-ENTRY PHONE FIELD
// ─────────────────────────────────────────────────────────────
const PHONE_TAGS = ["Work", "Home", "Mobile", "Fax", "Custom"];
function MultiPhoneField({ phones, onChange, label = "PHONE NUMBERS" }) {
  const add = () => onChange([...phones, { number: "", tag: "Work" }]);
  const upd = (i, k, v) => { const a = phones.map((p,j) => j===i ? {...p,[k]:v} : p); onChange(a); };
  const del = i => onChange(phones.filter((_,j) => j!==i));
  return (
    <div style={{ gridColumn: "1/-1" }}>
      <div style={fieldLabel}>{label}</div>
      {phones.map((p,i) => (
        <div key={i} style={{ display:"flex", gap:8, marginBottom:8, alignItems:"center" }}>
          <input value={p.number} onChange={e=>upd(i,"number",e.target.value)} placeholder="Phone number"
            style={{...inputStyle, flex:2}} />
          <select value={p.tag} onChange={e=>upd(i,"tag",e.target.value)}
            style={{...inputStyle, flex:1, cursor:"pointer"}}>
            {PHONE_TAGS.map(t=><option key={t}>{t}</option>)}
          </select>
          <button onClick={()=>del(i)} style={{background:"none",border:"none",cursor:"pointer",color:C.danger,fontSize:18,flexShrink:0}}>×</button>
        </div>
      ))}
      <button onClick={add} className="btn-transition" style={{
        padding:"8px 14px", background:C.bg, border:`1.5px dashed ${C.ivoryDark}`,
        borderRadius:8, cursor:"pointer", fontSize:11, color:C.goldDark, letterSpacing:1,
      }}>+ Add Phone</button>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────
// MULTI-ENTRY EMAIL FIELD
// ─────────────────────────────────────────────────────────────
function MultiEmailField({ emails, onChange, label = "EMAIL ADDRESSES" }) {
  const add = () => onChange([...emails, ""]);
  const upd = (i,v) => onChange(emails.map((e,j)=>j===i?v:e));
  const del = i => onChange(emails.filter((_,j)=>j!==i));
  return (
    <div style={{ gridColumn: "1/-1" }}>
      <div style={fieldLabel}>{label}</div>
      {emails.map((e,i) => (
        <div key={i} style={{ display:"flex", gap:8, marginBottom:8, alignItems:"center" }}>
          <input type="email" value={e} onChange={ev=>upd(i,ev.target.value)} placeholder="Email address"
            style={{...inputStyle, flex:1}} />
          <button onClick={()=>del(i)} style={{background:"none",border:"none",cursor:"pointer",color:C.danger,fontSize:18,flexShrink:0}}>×</button>
        </div>
      ))}
      <button onClick={add} className="btn-transition" style={{
        padding:"8px 14px", background:C.bg, border:`1.5px dashed ${C.ivoryDark}`,
        borderRadius:8, cursor:"pointer", fontSize:11, color:C.goldDark, letterSpacing:1,
      }}>+ Add Email</button>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────
// ORGANIZATION FORM
// ─────────────────────────────────────────────────────────────
const ENTITY_TYPES = ["LLC","Corporation","Partnership","Non-Profit","Other"];
const VISIBLE_TO   = ["All","Manager Only","Assigned Team"];

// Contact autocomplete field — searches clients list, shows "Add New Contact" if not found
function ContactAutocomplete({ label, value, onChange, clients, onAddNew, span2 }) {
  const [query, setQuery]   = useState(value || "");
  const [open, setOpen]     = useState(false);
  const ref                 = useRef(null);

  useEffect(() => { setQuery(value || ""); }, [value]);

  // Click-outside closes dropdown
  useEffect(() => {
    const handler = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  const matches = query.length > 0
    ? clients.filter(c => c.fullName.toLowerCase().includes(query.toLowerCase()))
    : clients.slice(0, 6);

  const exactMatch = clients.some(c => c.fullName.toLowerCase() === query.toLowerCase());

  const pick = name => { onChange(name); setQuery(name); setOpen(false); };

  return (
    <div ref={ref} style={span2 ? { gridColumn:"1/-1", position:"relative" } : { position:"relative" }}>
      <div style={fieldLabel}>{label.toUpperCase()}</div>
      <div style={{ position:"relative" }}>
        <input
          value={query}
          onChange={e => { setQuery(e.target.value); onChange(e.target.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
          placeholder={`Search contacts…`}
          style={{ ...inputStyle, paddingRight: 36 }}
        />
        <span style={{ position:"absolute", right:12, top:"50%", transform:"translateY(-50%)", fontSize:12, color:"#bbb", pointerEvents:"none" }}>▾</span>
      </div>
      {open && (
        <div style={{
          position:"absolute", top:"100%", left:0, right:0, zIndex:500,
          background:"white", border:`1.5px solid ${C.ivoryDark}`, borderRadius:10,
          boxShadow:"0 8px 32px rgba(0,0,0,0.12)", maxHeight:220, overflowY:"auto",
          marginTop:4,
        }}>
          {matches.length > 0 ? matches.map(c => (
            <div key={c.id} onMouseDown={() => pick(c.fullName)} style={{
              padding:"11px 14px", cursor:"pointer", fontSize:13, color:C.charcoal,
              borderBottom:`1px solid ${C.ivory}`,
              display:"flex", alignItems:"center", gap:10,
            }}
            onMouseEnter={e=>e.currentTarget.style.background=C.bg}
            onMouseLeave={e=>e.currentTarget.style.background="white"}>
              <div style={{
                width:28, height:28, borderRadius:"50%", background:`${C.goldDark}22`,
                display:"flex", alignItems:"center", justifyContent:"center",
                fontSize:11, color:C.goldDark, fontWeight:"bold", flexShrink:0,
              }}>{c.fullName.charAt(0)}</div>
              <div>
                <div style={{ fontWeight:"bold" }}>{c.fullName}</div>
                {c.email && <div style={{ fontSize:10, color:"#999" }}>{c.email}</div>}
              </div>
            </div>
          )) : (
            <div style={{ padding:"10px 14px", fontSize:12, color:"#aaa" }}>No contacts found</div>
          )}
          {!exactMatch && query.trim().length > 0 && (
            <div onMouseDown={() => { setOpen(false); onAddNew(query.trim(), label); }}
              style={{
                padding:"12px 14px", cursor:"pointer", fontSize:12,
                color:C.goldDark, borderTop:`1px solid ${C.ivory}`,
                display:"flex", alignItems:"center", gap:8, fontWeight:"bold",
              }}
              onMouseEnter={e=>e.currentTarget.style.background=`${C.goldDark}0D`}
              onMouseLeave={e=>e.currentTarget.style.background="white"}>
              <span style={{ fontSize:16 }}>＋</span>
              Add "{query.trim()}" as new contact
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function OrgForm({ initial, clients, onSave, onCancel, onAddNewContact }) {
  const blank = {
    name:"", sponsor:"", sponsor2:"", officeContact:"",
    mgmtContact:"", assistance:"", loanOfficer:"", address:"",
    entityType:"LLC",
    phones:[{ number:"", tag:"Work" }], emails:[""],
  };
  const [form, setForm] = useState(initial ? {...initial} : blank);
  const set = (k,v) => setForm(f=>({...f,[k]:v}));

  // "Add New Contact" inline: saves field key + prefill name, then hands off
  const handleAddNew = (prefillName, fieldLabel) => {
    // Store current form progress before opening new contact form
    onAddNewContact(prefillName, (newClient) => {
      // Callback fires when new client is saved — auto-fill the right field
      const fieldMap = {
        "Sponsor Information":          "sponsor",
        "Sponsor 2 Information":        "sponsor2",
        "Office Contact":               "officeContact",
        "Management Company Contact":   "mgmtContact",
        "Assistance":                   "assistance",
        "Loan Officer":                 "loanOfficer",
      };
      const key = fieldMap[fieldLabel];
      if (key) set(key, newClient.fullName);
    });
  };

  return (
    <div style={{ padding:"24px 20px 40px" }}>
      <div style={{ width:36, height:4, background:C.ivoryDark, borderRadius:2, margin:"0 auto 20px" }} />
      <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", marginBottom:24 }}>
        <h2 style={{ margin:0, fontSize:20, fontFamily:"Georgia, serif", fontWeight:"normal", color:C.charcoal }}>
          {initial ? "Edit Organization" : "Add Organization"}
        </h2>
        <button onClick={onCancel} style={{ background:"none", border:"none", fontSize:22, cursor:"pointer", color:"#aaa" }}>×</button>
      </div>
      <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:14 }}>
        <FormField label="Organization Name" value={form.name} onChange={v=>set("name",v)} required span2 />
        <SelectField label="Entity Type" value={form.entityType} onChange={v=>set("entityType",v)} options={ENTITY_TYPES} />
        <div /> {/* grid spacer */}
        <ContactAutocomplete label="Sponsor Information" value={form.sponsor} onChange={v=>set("sponsor",v)} clients={clients} onAddNew={handleAddNew} />
        <ContactAutocomplete label="Sponsor 2 Information" value={form.sponsor2} onChange={v=>set("sponsor2",v)} clients={clients} onAddNew={handleAddNew} />
        <ContactAutocomplete label="Office Contact" value={form.officeContact} onChange={v=>set("officeContact",v)} clients={clients} onAddNew={handleAddNew} />
        <ContactAutocomplete label="Management Company Contact" value={form.mgmtContact} onChange={v=>set("mgmtContact",v)} clients={clients} onAddNew={handleAddNew} />
        <ContactAutocomplete label="Assistance" value={form.assistance} onChange={v=>set("assistance",v)} clients={clients} onAddNew={handleAddNew} />
        <AddressField label="Address" value={form.address} onChange={v=>set("address",v)} span2 />
        <MultiPhoneField phones={form.phones} onChange={v=>set("phones",v)} />
        <MultiEmailField emails={form.emails} onChange={v=>set("emails",v)} />
      </div>
      <div style={{ display:"flex", gap:10, marginTop:24 }}>
        <button onClick={onCancel} className="btn-transition" style={{
          flex:1, padding:"14px", background:"white", border:`1.5px solid ${C.ivoryDark}`,
          borderRadius:12, cursor:"pointer", fontSize:13, color:C.charcoal,
        }}>Cancel</button>
        <button onClick={()=>{ if(!form.name.trim()){alert("Organization name is required.");return;} onSave(form); }}
          className="btn-transition" style={{
            flex:2, padding:"14px", background:C.goldDark, color:"white",
            border:"none", borderRadius:12, cursor:"pointer", fontSize:13, fontWeight:"bold", letterSpacing:1,
          }}>{initial ? "SAVE CHANGES" : "ADD ORGANIZATION"}</button>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────
// ORGS VIEW
// ─────────────────────────────────────────────────────────────
function OrgsView({ orgs, onAdd, onEdit, onDelete }) {
  const [q, setQ] = useState("");
  const [confirmDel, setConfirmDel] = useState(null);
  const filtered = orgs.filter(o => !q || [o.name,o.owner,o.loanOfficer,o.entityType,o.address].some(f=>(f||"").toLowerCase().includes(q.toLowerCase())));
  return (
    <div style={{ padding:"20px 16px 32px", maxWidth:860, margin:"0 auto", width:"100%" }}>
      <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", marginBottom:20, flexWrap:"wrap", gap:12 }}>
        <div>
          <div style={{ color:C.goldDark, fontSize:9, letterSpacing:4, marginBottom:4 }}>DIRECTORY</div>
          <h2 style={{ margin:0, fontSize:22, fontFamily:"Georgia, serif", fontWeight:"normal", color:C.charcoal }}>
            Organizations <span style={{ color:"#bbb", fontSize:16 }}>({orgs.length})</span>
          </h2>
        </div>
        <button onClick={onAdd} className="btn-transition" style={{
          padding:"12px 20px", background:C.charcoal, color:C.gold,
          border:"none", borderRadius:12, cursor:"pointer", fontSize:12, letterSpacing:2,
        }}>+ ADD ORG</button>
      </div>
      <div style={{ display:"flex", gap:8, alignItems:"center", marginBottom:10 }}>
        <input type="text" placeholder="🔍  Search organizations…" value={q} onChange={e=>setQ(e.target.value)}
          style={{...inputStyle, flex:1, marginBottom:0}} />
        <button onClick={()=>{
          const headers = ["Name","Entity Type","Owner","Loan Officer","Address","Phone","Email"];
          const rows = filtered.map(o=>[
            o.name,
            o.entityType||"",
            o.owner||"",
            o.loanOfficer||"",
            o.address||"",
            (o.phones||[]).map(p=>p.number).filter(Boolean).join("; "),
            (o.emails||[]).filter(Boolean).join("; "),
          ]);
          const csv = [headers,...rows].map(r=>r.map(v=>`"${String(v).replace(/"/g,'""')}"`).join(",")).join("\n");
          const blob = new Blob([csv],{type:"text/csv"});
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a"); a.href=url; a.download="organizations.csv"; a.click(); URL.revokeObjectURL(url);
        }} className="btn-transition" style={{
          padding:"9px 16px", background:C.success, color:"white", border:"none",
          borderRadius:8, cursor:"pointer", fontSize:11, fontWeight:"bold", letterSpacing:0.5,
          whiteSpace:"nowrap", flexShrink:0,
        }}>
          Export to Excel
        </button>
      </div>
      {filtered.length === 0
        ? <div style={{ textAlign:"center", padding:"50px 0", color:"#bbb" }}>No organizations found.</div>
        : filtered.map(o => (
          <div key={o.id} className="card-hover" style={{
            background:"white", border:`1px solid ${C.ivoryDark}`, borderLeft:`4px solid ${C.goldDark}`,
            borderRadius:14, padding:"18px 18px 14px", marginBottom:12,
            boxShadow:"0 1px 4px rgba(0,0,0,0.05)",
          }}>
            {/* TOP ROW: Name + Entity Badge + Actions */}
            <div style={{ display:"flex", alignItems:"flex-start", justifyContent:"space-between", gap:10, marginBottom:10 }}>
              <div style={{ flex:1, minWidth:0 }}>
                <div style={{ display:"flex", alignItems:"center", gap:8, flexWrap:"wrap" }}>
                  <span style={{ fontWeight:"bold", fontSize:15, fontFamily:"Georgia, serif", color:C.charcoal, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>{o.name}</span>
                  <span style={{ fontSize:9, padding:"3px 9px", borderRadius:10, letterSpacing:1, background:`${C.goldDark}18`, color:C.goldDark, border:`1px solid ${C.goldDark}33`, fontWeight:"bold", whiteSpace:"nowrap" }}>
                    {o.entityType}
                  </span>
                </div>
              </div>
              <div style={{ display:"flex", gap:6, flexShrink:0, alignItems:"center" }}>
                <ThreeDotMenu items={[
                  { icon: "✏️", label: "Edit Organization", onClick: () => onEdit(o) },
                  { icon: "🗑",  label: "Delete",             onClick: () => setConfirmDel(o), danger: true },
                ]} />
              </div>
            </div>

            {/* MIDDLE ROW: Owner + Loan Officer side by side */}
            <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:10, marginBottom:10 }}>
              <div>
                <div style={{ fontSize:9, color:"#bbb", letterSpacing:1.5, marginBottom:2 }}>OWNER</div>
                <div style={{ fontSize:13, color:C.charcoal, fontWeight:"bold" }}>{o.owner||"—"}</div>
              </div>
              <div>
                <div style={{ fontSize:9, color:"#bbb", letterSpacing:1.5, marginBottom:2 }}>LOAN OFFICER</div>
                <div style={{ fontSize:13, color:C.charcoal }}>{o.loanOfficer||"—"}</div>
              </div>
            </div>

            {/* FOOTER: Address · Phone · Email */}
            <div style={{ borderTop:`1px solid ${C.ivory}`, paddingTop:10, display:"flex", flexDirection:"column", gap:6 }}>
              {o.address && (
                <a href={`https://maps.google.com/?q=${encodeURIComponent(o.address)}`} target="_blank" rel="noopener noreferrer"
                  style={{ fontSize:12, color:C.charcoal, textDecoration:"none", display:"flex", alignItems:"center", gap:5 }}>
                  <span style={{ color:C.goldDark }}>📍</span>
                  <span style={{ borderBottom:`1px solid ${C.gold}`, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>{o.address}</span>
                </a>
              )}
              {o.createdBy && <div style={{ fontSize:11, color:"#999" }}>👤 Created by {o.createdBy}</div>}
              <div style={{ display:"flex", gap:16, flexWrap:"wrap" }}>
                {o.phones?.find(p=>p.number) && (
                  <a href={`tel:${o.phones.find(p=>p.number).number}`}
                    style={{ fontSize:12, color:C.charcoal, textDecoration:"none", display:"flex", alignItems:"center", gap:4 }}>
                    <span style={{ color:C.goldDark }}>📞</span>
                    <span style={{ borderBottom:`1px solid ${C.gold}` }}>{o.phones.find(p=>p.number).number}</span>
                    <span style={{ fontSize:9, color:"#aaa" }}>({o.phones.find(p=>p.number).tag})</span>
                  </a>
                )}
                {o.emails?.find(Boolean) && (
                  <a href={`mailto:${o.emails.find(Boolean)}`}
                    style={{ fontSize:12, color:C.charcoal, textDecoration:"none", display:"flex", alignItems:"center", gap:4, minWidth:0 }}>
                    <span style={{ color:C.goldDark }}>✉</span>
                    <span style={{ borderBottom:`1px solid ${C.gold}`, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>{o.emails.find(Boolean)}</span>
                  </a>
                )}
              </div>
            </div>
          </div>
        ))
      }
      {confirmDel && (
        <ConfirmModal title="Delete Organization" message={`Remove "${confirmDel.name}"? This cannot be undone.`}
          confirmLabel="Delete" danger
          onConfirm={()=>{ onDelete(confirmDel.id); setConfirmDel(null); }}
          onCancel={()=>setConfirmDel(null)} />
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────
// DEAL FORM — inline quick-add for contact/org, auto createdBy, visibleTo
// ─────────────────────────────────────────────────────────────
const SEL_STYLE = {
  cursor:"pointer", appearance:"none",
  backgroundImage:`url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='8' viewBox='0 0 12 8'%3E%3Cpath d='M1 1l5 5 5-5' stroke='%23888' stroke-width='1.5' fill='none'/%3E%3C/svg%3E")`,
  backgroundRepeat:"no-repeat", backgroundPosition:"right 14px center",
};

// Inline search+create for Contact/Org in DealForm
function DealLinkField({ label, items, value, onChange, onAddNew, idField, nameField }) {
  const [q, setQ]       = useState(() => { const found = items.find(i=>i[idField]===Number(value)||i[idField]===value); return found ? found[nameField] : ""; });
  const [open, setOpen] = useState(false);
  const ref             = useRef(null);

  useEffect(() => {
    const found = items.find(i=>i[idField]===Number(value)||i[idField]===value);
    setQ(found ? found[nameField] : "");
  }, [value, items]);

  useEffect(() => {
    const h = e => { if(ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, []);

  const matches = q.trim()
    ? items.filter(i=>(i[nameField]||"").toLowerCase().includes(q.toLowerCase()))
    : items.slice(0,8);
  const exactMatch = items.some(i=>(i[nameField]||"").toLowerCase()===q.toLowerCase());

  const pick = item => { onChange(item[idField]); setQ(item[nameField]); setOpen(false); };

  return (
    <div ref={ref} style={{ position:"relative" }}>
      <div style={fieldLabel}>{label.toUpperCase()}</div>
      <div style={{ position:"relative" }}>
        <input value={q} onChange={e=>{ setQ(e.target.value); setOpen(true); if(!e.target.value) onChange(""); }}
          onFocus={()=>setOpen(true)} placeholder={`Search or create ${label.toLowerCase()}…`}
          style={{...inputStyle, paddingRight:36}} />
        <span style={{ position:"absolute", right:12, top:"50%", transform:"translateY(-50%)", fontSize:12, color:"#bbb", pointerEvents:"none" }}>▾</span>
      </div>
      {open && (
        <div style={{ position:"absolute", top:"100%", left:0, right:0, zIndex:600, background:"white", border:`1.5px solid ${C.ivoryDark}`, borderRadius:10, boxShadow:"0 8px 32px rgba(0,0,0,0.12)", maxHeight:200, overflowY:"auto", marginTop:4 }}>
          {matches.length>0 ? matches.map(item=>(
            <div key={item[idField]} onMouseDown={()=>pick(item)}
              style={{ padding:"10px 14px", cursor:"pointer", fontSize:13, color:C.charcoal, borderBottom:`1px solid ${C.ivory}`, display:"flex", alignItems:"center", gap:10 }}
              onMouseEnter={e=>e.currentTarget.style.background=C.bg}
              onMouseLeave={e=>e.currentTarget.style.background="white"}>
              <div style={{ width:26, height:26, borderRadius:"50%", background:`${C.goldDark}22`, display:"flex", alignItems:"center", justifyContent:"center", fontSize:11, color:C.goldDark, fontWeight:"bold", flexShrink:0 }}>{(item[nameField]||"?").charAt(0)}</div>
              <span style={{ fontWeight:"bold" }}>{item[nameField]}</span>
            </div>
          )) : <div style={{ padding:"10px 14px", fontSize:12, color:"#aaa" }}>No {label.toLowerCase()} found</div>}
          {!exactMatch && q.trim().length>0 && (
            <div onMouseDown={()=>{ setOpen(false); onAddNew(q.trim()); }}
              style={{ padding:"11px 14px", cursor:"pointer", fontSize:12, color:C.goldDark, borderTop:`1px solid ${C.ivory}`, display:"flex", alignItems:"center", gap:8, fontWeight:"bold" }}
              onMouseEnter={e=>e.currentTarget.style.background=`${C.goldDark}0D`}
              onMouseLeave={e=>e.currentTarget.style.background="white"}>
              <span style={{ fontSize:16 }}>＋</span> Add "{q.trim()}" as new {label.toLowerCase()}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function DealForm({ initial, clients, orgs, onSave, onCancel, currentUser, onAddNewContact, onAddNewOrg }) {
  const blank = {
    contactId:"", orgId:"",
    address:"", value:"", closingDate:"",
    createdBy: currentUser?.name || "",
    dealType:"Regular", dealStage:"intake",
    paymentAmount:"",
    visibleTo:"all",
    notes:"",
    dealNotes: [],
    dealFiles: { folders: [], rootFiles: [] },
    _pendingCompleteNote: null,
  };
  const [form, setForm] = useState(initial
    ? {...initial, paymentAmount:initial.paymentAmount||"", value:initial.value||"", createdBy:initial.createdBy||currentUser?.name||"", dealNotes:initial.dealNotes||[], dealFiles:initial.dealFiles||{ folders: [], rootFiles: [] }}
    : blank);
  const [pendingStage, setPendingStage] = useState(null);
  const [newNote, setNewNote] = useState("");
  const [pendingDeleteNote, setPendingDeleteNote] = useState(null);
  const set = (k,v) => setForm(f=>({...f,[k]:v}));

  const isPriority = form.dealType === "Priority";

  return (
    <div style={{ padding:"24px 20px 48px" }}>
      <div style={{ width:36, height:4, background:C.ivoryDark, borderRadius:2, margin:"0 auto 20px" }} />
      <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", marginBottom:20 }}>
        <div style={{ display:"flex", alignItems:"center", gap:10 }}>
          <h2 style={{ margin:0, fontSize:20, fontFamily:"Georgia, serif", fontWeight:"normal", color: isPriority ? C.danger : C.charcoal }}>
            {initial ? "Edit Deal" : "Add Deal"}
          </h2>
          {isPriority && (
            <span style={{ fontSize:10, letterSpacing:1, padding:"4px 10px", borderRadius:10, background:"#FEE2E2", color:C.danger, border:`1px solid ${C.danger}44`, fontWeight:"bold", animation:"pulse 2s infinite" }}>
              ● PRIORITY
            </span>
          )}
        </div>
        <button onClick={onCancel} style={{ background:"none", border:"none", fontSize:22, cursor:"pointer", color:"#aaa" }}>×</button>
      </div>

      {/* Pipeline progress bar */}
      <div style={{ background: isPriority ? "#FEE2E2" : C.bg, borderRadius:12, padding:"14px 12px", marginBottom:20, border: isPriority ? `1px solid ${C.danger}33` : "none" }}>
        <div style={{ fontSize:9, letterSpacing:2, color: isPriority ? C.danger : "#999", marginBottom:10 }}>DEAL PROGRESS</div>
        <DealPipeline currentStage={form.dealStage} />
      </div>

      <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:14 }}>

        {/* Organization — inline quick-add */}
        <DealLinkField label="Organization" items={orgs} value={form.orgId}
          onChange={v=>set("orgId",v)} idField="id" nameField="name"
          onAddNew={name=>onAddNewOrg(name, newO=>set("orgId", newO.id))} />

        <AddressField label="Address" value={form.address} onChange={v=>set("address",v)} span2 />

        {/* Value */}
        <div>
          <div style={fieldLabel}>VALUE</div>
          <div style={{ position:"relative" }}>
            <span style={{ position:"absolute", left:14, top:"50%", transform:"translateY(-50%)", color:"#888", fontSize:14 }}>$</span>
            <input type="number" value={form.value} onChange={e=>set("value",e.target.value)} placeholder="0" style={{...inputStyle, paddingLeft:28}} />
          </div>
        </div>

        <FormField label="Expected Closing Date" type="date" value={form.closingDate} onChange={v=>set("closingDate",v)} />

        {/* Created By — auto-populated, read-only display */}
        <div>
          <div style={fieldLabel}>CREATED BY</div>
          <div style={{ ...inputStyle, background:"#f8f8f8", color:"#888", display:"flex", alignItems:"center", gap:8, cursor:"default" }}>
            <span style={{ fontSize:14 }}>👤</span>
            <span>{form.createdBy || "—"}</span>
          </div>
        </div>

        {/* Deal Type — Priority bold red styling */}
        <div>
          <div style={fieldLabel}>DEAL TYPE</div>
          <select value={form.dealType} onChange={e=>set("dealType",e.target.value)}
            style={{...inputStyle,...SEL_STYLE,
              color: form.dealType==="Priority" ? C.danger : C.charcoal,
              fontWeight: form.dealType==="Priority" ? "bold" : "normal",
              border: form.dealType==="Priority" ? `2px solid ${C.danger}` : `1.5px solid ${C.ivoryDark}`,
              background: form.dealType==="Priority" ? "#FEF2F2" : C.bg,
            }}>
            <option value="Regular">Regular</option>
            <option value="Priority">Priority</option>
          </select>
        </div>

        {/* Deal Stage */}
        <div>
          <div style={fieldLabel}>DEAL STAGE</div>
          <select value={form.dealStage} onChange={e=>setPendingStage(e.target.value)} style={{...inputStyle,...SEL_STYLE}}>
            {DEAL_STAGES.map(s=><option key={s.id} value={s.id}>{s.icon} {s.label}</option>)}
          </select>
        </div>

        {/* Payment Amount only (no status) */}
        <div>
          <div style={fieldLabel}>PAYMENT AMOUNT ($)</div>
          <div style={{ position:"relative" }}>
            <span style={{ position:"absolute", left:14, top:"50%", transform:"translateY(-50%)", color:"#888", fontSize:14 }}>$</span>
            <input type="number" value={form.paymentAmount} onChange={e=>set("paymentAmount",e.target.value)} placeholder="0" style={{...inputStyle, paddingLeft:28}} />
          </div>
        </div>

        {/* Visible To */}
        <div>
          <div style={fieldLabel}>VISIBLE TO</div>
          <select value={form.visibleTo} onChange={e=>set("visibleTo",e.target.value)} style={{...inputStyle,...SEL_STYLE}}>
            <option value="all">Visible to All</option>
            <option value="managers">Managers Only</option>
            <option value="workers">Regular Workers</option>
          </select>
        </div>

        <FormField label="Notes / Comments" value={form.notes} onChange={v=>set("notes",v)} textarea span2 />

        {/* Deal Notes - Free text notes with Complete button and history */}
        <div style={{ gridColumn: "1/-1" }}>
          <div style={fieldLabel}>DEAL NOTES (FREE TEXT)</div>
          <div style={{ display:"flex", gap:8, marginBottom:12, alignItems:"flex-start" }}>
            <textarea value={newNote} onChange={e=>setNewNote(e.target.value)} placeholder="Add a note about this deal..."
              style={{...inputStyle, flex:1, resize:"vertical"}} rows={2} />
            <button onClick={()=>{
              if(newNote.trim()) {
                const noteId = Date.now();
                set("dealNotes", [...(form.dealNotes||[]), {id:noteId, text:newNote.trim(), done:false, createdAt:new Date().toISOString().slice(0,10)}]);
                setNewNote("");
              }
            }} style={{
              padding:"11px 16px", background:C.charcoal, color:C.gold, border:"none", borderRadius:8,
              cursor:"pointer", fontSize:11, fontWeight:"bold", letterSpacing:1, whiteSpace:"nowrap", marginTop:2
            }}>+ ADD NOTE</button>
          </div>
          {/* Active notes (not done) */}
          {(form.dealNotes||[]).filter(n=>!n.done).length>0 && (
            <div style={{ background:C.bg, borderRadius:10, padding:"12px 14px", marginBottom:12 }}>
              {(form.dealNotes||[]).filter(n=>!n.done).map(note=>(
                <div key={note.id} style={{ display:"flex", alignItems:"flex-start", gap:10, marginBottom:10, paddingBottom:10, borderBottom:`1px solid ${C.ivory}` }}>
                  <div style={{ flex:1, minWidth:0 }}>
                    <div style={{ fontSize:13, color:C.charcoal, lineHeight:1.5 }}>{note.text}</div>
                    <div style={{ fontSize:9, color:"#aaa", marginTop:4 }}>{note.createdAt}</div>
                  </div>
                  <div style={{ display:"flex", flexDirection:"column", alignItems:"flex-end", gap:6, flexShrink:0, marginTop:2 }}>
                    <button onClick={()=>set("_pendingCompleteNote", note.id)}
                      style={{ padding:"5px 12px", background:C.success, color:"white", border:"none", borderRadius:6, cursor:"pointer", fontSize:10, fontWeight:"bold", letterSpacing:0.5, whiteSpace:"nowrap" }}>
                      Complete
                    </button>
                    <button onClick={()=>setPendingDeleteNote(note.id)}
                      style={{ background:"none", border:"none", cursor:"pointer", color:C.danger, fontSize:11, fontWeight:"bold", textDecoration:"underline", padding:"2px 0", whiteSpace:"nowrap", letterSpacing:0.3 }}>
                      Delete
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
          {/* Completed notes history */}
          {(form.dealNotes||[]).filter(n=>n.done).length>0 && (
            <div style={{ marginTop:8 }}>
              <div style={{ fontSize:9, color:"#aaa", letterSpacing:2, marginBottom:6 }}>COMPLETED NOTES HISTORY</div>
              <div style={{ background:"#F0FFF4", borderRadius:10, padding:"10px 14px", border:`1px solid ${C.success}33` }}>
                {(form.dealNotes||[]).filter(n=>n.done).map(note=>(
                  <div key={note.id} style={{ display:"flex", alignItems:"flex-start", gap:10, marginBottom:8, paddingBottom:8, borderBottom:`1px solid ${C.success}22` }}>
                    <span style={{ color:C.success, fontSize:16, flexShrink:0, marginTop:1 }}>✔</span>
                    <div style={{ flex:1, minWidth:0 }}>
                      <div style={{ fontSize:12, color:"#555", lineHeight:1.5, textDecoration:"line-through" }}>{note.text}</div>
                      <div style={{ fontSize:9, color:"#aaa", marginTop:3 }}>Completed · {note.createdAt}</div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Deal File Manager — same as Contact File Manager */}
        <ContactFileManager value={form.dealFiles || { folders: [], rootFiles: [] }} onChange={v=>set("dealFiles",v)} />
      </div>

      {/* Stage change confirmation */}
      {pendingStage && pendingStage !== form.dealStage && (
        <ConfirmModal title="Update Deal Stage" message={`Move this deal to "${stageInfo(pendingStage).label}"?`}
          confirmLabel="Update Stage"
          onConfirm={()=>{ set("dealStage",pendingStage); setPendingStage(null); }}
          onCancel={()=>setPendingStage(null)} />
      )}

      {/* Complete note confirmation */}
      {form._pendingCompleteNote && (
        <ConfirmModal title="Complete Note"
          message="This note will be archived from the active deal view. It will remain fully accessible in the completed notes history for reference."
          confirmLabel="Mark Complete"
          onConfirm={()=>{
            set("dealNotes", (form.dealNotes||[]).map(n=>n.id===form._pendingCompleteNote?{...n,done:true}:n));
            set("_pendingCompleteNote", null);
          }}
          onCancel={()=>set("_pendingCompleteNote", null)} />
      )}

      {/* Delete note confirmation */}
      {pendingDeleteNote && (
        <ConfirmModal title="Delete Note"
          message="Are you sure you want to permanently delete this note? This action cannot be undone."
          confirmLabel="Delete Note"
          danger
          onConfirm={()=>{
            set("dealNotes", (form.dealNotes||[]).filter(n=>n.id!==pendingDeleteNote));
            setPendingDeleteNote(null);
          }}
          onCancel={()=>setPendingDeleteNote(null)} />
      )}

      <div style={{ display:"flex", gap:10, marginTop:24 }}>
        <button onClick={onCancel} className="btn-transition" style={{ flex:1, padding:"14px", background:"white", border:`1.5px solid ${C.ivoryDark}`, borderRadius:12, cursor:"pointer", fontSize:13, color:C.charcoal }}>Cancel</button>
        <button onClick={()=>{ if(!form.address.trim()){alert("Address is required.");return;} onSave({...form, value:parseFloat(form.value)||0, paymentAmount:parseFloat(form.paymentAmount)||0}); }}
          className="btn-transition" style={{
            flex:2, padding:"14px",
            background: isPriority ? C.danger : C.goldDark,
            color:"white", border:"none", borderRadius:12,
            cursor:"pointer", fontSize:13, fontWeight:"bold", letterSpacing:1,
            boxShadow: isPriority ? `0 4px 16px ${C.danger}44` : "none",
          }}>
          {initial ? "SAVE CHANGES" : "ADD DEAL"}
        </button>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────
// DEALS VIEW — pipeline hub with stage workflow + Priority/Regular styling
// ─────────────────────────────────────────────────────────────
function DealsView({ deals, clients, orgs, onAdd, onEdit, onDelete, onStageChange }) {
  const [q, setQ]               = useState("");
  const [typeFilter, setType]   = useState("all");
  const [stageFilter, setStage] = useState("all");
  const [confirmDel, setConfirmDel] = useState(null);

  const getClient = id => clients.find(c=>c.id===Number(id));
  const getOrg    = id => orgs.find(o=>o.id===Number(id));

  const isInactiveStage = d => d.dealStage === "cancelled" || d.dealStage === "completed";

  const filtered = deals.filter(d=>{
    const cl = getClient(d.contactId), org = getOrg(d.orgId);
    const matchQ = !q || [d.address,cl?.fullName,org?.name,d.createdBy].some(f=>(f||"").toLowerCase().includes(q.toLowerCase()));
    const matchT = typeFilter==="all" || d.dealType===typeFilter;
    const matchS = stageFilter==="all" || d.dealStage===stageFilter;

    // If explicitly filtering for completed/cancelled: show them
    const explicitInactiveFilter = stageFilter==="completed" || stageFilter==="cancelled";
    // If searching: show all matching deals (including completed/cancelled)
    const isSearching = q.trim().length > 0;
    // Default "all stages" view: hide completed and cancelled
    const passesActiveRule = explicitInactiveFilter || isSearching || !isInactiveStage(d);

    return matchQ && matchT && matchS && passesActiveRule;
  });

  const activeDeals    = deals.filter(d => !isInactiveStage(d));
  const totalValue     = activeDeals.reduce((s,d)=>s+(d.value||0),0);
  const priorityCount  = activeDeals.filter(d=>d.dealType==="Priority").length;

  return (
    <div style={{ padding:"20px 16px 32px", maxWidth:900, margin:"0 auto", width:"100%" }}>

      {/* Header */}
      <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", marginBottom:20, flexWrap:"wrap", gap:12 }}>
        <div>
          <div style={{ color:C.goldDark, fontSize:9, letterSpacing:4, marginBottom:4 }}>PIPELINE HUB</div>
          <h2 style={{ margin:0, fontSize:22, fontFamily:"Georgia, serif", fontWeight:"normal", color:C.charcoal }}>
            Deals <span style={{ color:"#bbb", fontSize:16 }}>({deals.length})</span>
            {priorityCount>0 && <span style={{ fontSize:11, marginLeft:10, color:C.danger, fontWeight:"bold" }}>● {priorityCount} Priority</span>}
          </h2>
        </div>
        <button onClick={onAdd} className="btn-transition" style={{ padding:"12px 20px", background:C.charcoal, color:C.gold, border:"none", borderRadius:12, cursor:"pointer", fontSize:12, letterSpacing:2 }}>+ ADD DEAL</button>
      </div>

      {/* KPI strip */}
      <div style={{ display:"grid", gridTemplateColumns:"repeat(3, 1fr)", gap:8, marginBottom:20 }}>
        <div style={{ background:"white", borderRadius:12, padding:"12px 10px", border:`1px solid ${C.ivoryDark}`, borderTop:`3px solid ${C.goldDark}`, textAlign:"center" }}>
          <div style={{ fontSize:8, color:"#aaa", letterSpacing:1.5 }}>TOTAL VALUE</div>
          <div style={{ fontSize:16, fontWeight:"bold", fontFamily:"Georgia, serif", color:C.goldDark, marginTop:4 }}>{fmt$(totalValue)}</div>
          <div style={{ fontSize:9, color:"#ccc", marginTop:2 }}>open deals only</div>
        </div>
        <div style={{ background:"white", borderRadius:12, padding:"12px 10px", border:`1px solid ${C.ivoryDark}`, borderTop:`3px solid ${C.info}`, textAlign:"center" }}>
          <div style={{ fontSize:8, color:"#aaa", letterSpacing:1.5 }}>TOTAL DEALS</div>
          <div style={{ fontSize:16, fontWeight:"bold", fontFamily:"Georgia, serif", color:C.info, marginTop:4 }}>{activeDeals.length}</div>
          <div style={{ fontSize:9, color:"#ccc", marginTop:2 }}>open deals only</div>
        </div>
        <button onClick={() => setType(typeFilter === "Priority" ? "all" : "Priority")} className="btn-transition"
          style={{ background: typeFilter === "Priority" ? `${C.danger}18` : "white", borderRadius:12, padding:"12px 10px",
            border:`1.5px solid ${typeFilter === "Priority" ? C.danger : C.ivoryDark}`, borderTop:`3px solid ${C.danger}`,
            textAlign:"center", cursor:"pointer", display:"block", width:"100%" }}>
          <div style={{ fontSize:8, color: typeFilter === "Priority" ? C.danger : "#aaa", letterSpacing:1.5 }}>PRIORITY</div>
          <div style={{ fontSize:16, fontWeight:"bold", fontFamily:"Georgia, serif", color:C.danger, marginTop:4 }}>{priorityCount}</div>
          <div style={{ fontSize:9, color: typeFilter === "Priority" ? C.danger : "#ccc", marginTop:2 }}>
            {typeFilter === "Priority" ? "▴ filtering now" : "tap to filter"}
          </div>
        </button>
      </div>

      {/* Filters */}
      <div style={{ background:"white", borderRadius:14, padding:"14px", marginBottom:16, border:`1px solid ${C.ivoryDark}` }}>
        <input type="text" placeholder="🔍  Search deals by address, contact, org…" value={q} onChange={e=>setQ(e.target.value)}
          style={{...inputStyle, marginBottom:10, fontSize:13}} />
        <div style={{ display:"flex", gap:8, flexWrap:"wrap" }}>
          <select value={typeFilter} onChange={e=>setType(e.target.value)} style={{ flex:1, minWidth:110, padding:"9px 12px", background:C.bg, border:`1.5px solid ${C.ivoryDark}`, borderRadius:8, fontSize:12, cursor:"pointer" }}>
            <option value="all">All Types</option>
            <option value="Regular">Regular</option>
            <option value="Priority">Priority</option>
          </select>
          <select value={stageFilter} onChange={e=>setStage(e.target.value)} style={{ flex:2, minWidth:160, padding:"9px 12px", background:C.bg, border:`1.5px solid ${C.ivoryDark}`, borderRadius:8, fontSize:12, cursor:"pointer" }}>
            <option value="all">All Stages</option>
            {DEAL_STAGES.map(s=><option key={s.id} value={s.id}>{s.icon} {s.label}</option>)}
          </select>
        </div>
      </div>

      {/* Stage quick-filter pills */}
      <div style={{ display:"flex", gap:6, flexWrap:"wrap", marginBottom:16 }}>
        {DEAL_STAGES.map(s=>{
          const cnt = deals.filter(d=>d.dealStage===s.id).length;
          if(!cnt) return null;
          return (
            <button key={s.id} onClick={()=>setStage(stageFilter===s.id?"all":s.id)} className="btn-transition"
              style={{ padding:"4px 10px", borderRadius:20, cursor:"pointer", fontSize:10, border:`1px solid ${s.color}33`,
                background:stageFilter===s.id?s.color:s.bg, color:stageFilter===s.id?"white":s.color }}>
              {s.icon} {s.label} ({cnt})
            </button>
          );
        })}
      </div>

      <div style={{ color:"#aaa", fontSize:11, marginBottom:12 }}>{filtered.length} deal{filtered.length!==1?"s":""} shown</div>

      {/* Deal cards */}
      {filtered.length===0
        ? <div style={{ textAlign:"center", padding:"50px 0", color:"#bbb" }}>No deals found. <span style={{ color:C.goldDark, cursor:"pointer" }} onClick={onAdd}>Add one →</span></div>
        : filtered.map(d=>{
          const cl   = getClient(d.contactId);
          const org  = getOrg(d.orgId);
          const s    = stageInfo(d.dealStage);
          const isPri = d.dealType==="Priority";
          const isInactive = isInactiveStage(d);

          return (
            <div key={d.id} className="card-hover" style={{
              background: isInactive ? "#FFF5F5" : "white", borderRadius:14, marginBottom:12, overflow:"visible",
              border:`1px solid ${isInactive ? C.danger+"44" : isPri ? C.danger+"55" : C.ivoryDark}`,
              borderLeft:`4px solid ${isInactive ? C.danger : isPri ? C.danger : s.color}`,
              boxShadow: isPri || isInactive ? `0 2px 12px ${C.danger}18` : "0 1px 4px rgba(0,0,0,0.05)",
            }}>
              {/* Card header */}
              <div style={{ padding:"14px 16px" }}>
                <div style={{ display:"flex", justifyContent:"space-between", alignItems:"flex-start", gap:10 }}>
                  <div style={{ flex:1, minWidth:0 }}>
                    {/* Title row */}
                    <div style={{ display:"flex", alignItems:"center", gap:8, flexWrap:"wrap", marginBottom:4 }}>
                      <span style={{ fontWeight:"bold", fontSize:14, fontFamily:"Georgia, serif", color: isPri ? C.danger : C.charcoal, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>
                        {d.address||"No address"}
                      </span>
                      {isPri && (
                        <span style={{ fontSize:9, letterSpacing:1, padding:"3px 8px", borderRadius:10, background:"#FEE2E2", color:C.danger, border:`1px solid ${C.danger}33`, fontWeight:"bold", whiteSpace:"nowrap" }}>
                          ● PRIORITY
                        </span>
                      )}
                      {isInactive && (
                        <span style={{ fontSize:9, letterSpacing:1, padding:"3px 8px", borderRadius:10, background:"#FEE2E2", color:C.danger, border:`1px solid ${C.danger}33`, fontWeight:"bold", whiteSpace:"nowrap" }}>
                          ● {d.dealStage === "completed" ? "COMPLETED" : "CANCELLED"}
                        </span>
                      )}
                    </div>
                    {/* Meta */}
                    <div style={{ fontSize:11, color:"#999" }}>
                      👤 {cl?.fullName||"—"} &nbsp;·&nbsp; 🏢 {org?.name||"—"}
                    </div>
                    <div style={{ display:"flex", gap:8, marginTop:6, flexWrap:"wrap", alignItems:"center" }}>
                      <StageBadge stageId={d.dealStage} small />
                      {d.closingDate && <span style={{ fontSize:10, color:"#aaa" }}>📅 {d.closingDate}</span>}
                      {d.createdBy && <span style={{ fontSize:10, color:"#aaa" }}>✍️ Created by {d.createdBy}</span>}
                      {d.visibleTo && d.visibleTo!=="all" && <span style={{ fontSize:9, padding:"3px 8px", borderRadius:10, background:`${C.info}18`, color:C.info, border:`1px solid ${C.info}33` }}>👁 {d.visibleTo==="managers"?"Managers Only":"Workers Only"}</span>}
                    </div>
                  </div>
                  <div style={{ display:"flex", alignItems:"flex-start", gap:8, flexShrink:0 }}>
                    <div style={{ textAlign:"right" }}>
                      <div style={{ fontSize:18, fontWeight:"bold", fontFamily:"Georgia, serif", color: isPri ? C.danger : C.goldDark }}>{fmt$(d.value)}</div>
                    </div>
                    <ThreeDotMenu items={[
                      { icon: "✏️", label: "Edit Deal",   onClick: () => onEdit(d) },
                      { icon: "🗑",  label: "Delete Deal", onClick: () => setConfirmDel(d), danger: true },
                    ]} />
                  </div>
                </div>

                {/* Pipeline mini-strip */}
                <div style={{ marginTop:12, overflowX:"auto" }}>
                  <DealPipeline currentStage={d.dealStage} />
                </div>

                {d.notes && <div style={{ marginTop:10, fontSize:12, color:"#888", lineHeight:1.5, background:C.bg, borderRadius:8, padding:"8px 10px" }}>{d.notes}</div>}

                {/* Active reminder notes shown on card */}
                {(d.dealNotes||[]).filter(n=>!n.done).length>0 && (
                  <div style={{ marginTop:10, background:"#FFFBEB", borderRadius:8, padding:"8px 10px", border:`1px solid ${C.warning}33` }}>
                    <div style={{ fontSize:9, color:C.warning, letterSpacing:1.5, marginBottom:6 }}>📌 REMINDERS</div>
                    {(d.dealNotes||[]).filter(n=>!n.done).map(note=>(
                      <div key={note.id} style={{ fontSize:12, color:C.charcoal, lineHeight:1.5, marginBottom:4, paddingBottom:4, borderBottom:`1px solid ${C.warning}22` }}>
                        · {note.text}
                        <span style={{ fontSize:9, color:"#aaa", marginLeft:8 }}>{note.createdAt}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          );
        })
      }

      {confirmDel && (
        <ConfirmModal title="Delete Deal" message={`Remove deal at "${confirmDel.address}"? This cannot be undone.`}
          confirmLabel="Delete" danger
          onConfirm={()=>{onDelete(confirmDel.id);setConfirmDel(null);}}
          onCancel={()=>setConfirmDel(null)} />
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────
// MAIN APP
// ─────────────────────────────────────────────────────────────
export default function App() {
  const [splash,           setSplash]           = useState(true);
  const [user,             setUser]             = useState(null);
  const [workers,          setWorkers]          = useState([]);
  const [lenders,          setLenders]          = useState([]);
  const [clients,          setClients]          = useState([]);
  const [dataLoading,      setDataLoading]      = useState(false);
  const [authChecked,      setAuthChecked]      = useState(false);
  const [resetToken,       setResetToken]       = useState(() => {
    const h = (typeof window !== "undefined" && window.location.hash) || "";
    return h.startsWith("#reset=") ? h.slice(7) : "";
  });
  const [dataError,        setDataError]        = useState("");
  const [view,             setView]             = useState("dashboard");
  const [sidebarOpen,      setSidebarOpen]      = useState(false);
  const [selectedCategory, setSelectedCategory] = useState(null);
  const [selectedLocation, setSelectedLocation] = useState(null);
  const [editingLender,    setEditingLender]    = useState(null);
  const [formMode,         setFormMode]         = useState(null);
  const [clientFormOpen,   setClientFormOpen]   = useState(false);
  const [editingClient,    setEditingClient]    = useState(null);
  const [orgs,             setOrgs]             = useState([]);
  const [deals,            setDeals]            = useState([]);
  const [orgFormOpen,       setOrgFormOpen]      = useState(false);
  const [editingOrg,        setEditingOrg]       = useState(null);
  const [dealFormOpen,      setDealFormOpen]     = useState(false);
  const [editingDeal,       setEditingDeal]      = useState(null);
  // Inline "Add New Contact" — from OrgForm or DealForm
  const [addContactInline,  setAddContactInline] = useState(null);
  // Inline "Add New Org" — from DealForm
  const [addOrgInline,      setAddOrgInline]     = useState(null);

  // ── Load everything from Supabase once, on app start ──────────
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    (async () => {
      try {
        const [wRes, cRes, oRes, dRes, lRes] = await Promise.all([
          supabase.from("workers").select("*"),
          supabase.from("clients").select("*"),
          supabase.from("orgs").select("*"),
          supabase.from("deals").select("*"),
          supabase.from("lenders").select("*"),
        ]);
        if (cancelled) return;
        const firstError = [wRes, cRes, oRes, dRes, lRes].find(r => r.error);
        if (firstError) { setDataError(firstError.error.message); setDataLoading(false); return; }

        setWorkers((wRes.data || []).map(fromDbWorker));
        setClients((cRes.data || []).map(fromDbClient));
        setOrgs((oRes.data || []).map(fromDbOrg));
        setDeals((dRes.data || []).map(fromDbDeal));
        setLenders((lRes.data || []).map(fromDbLender));
        setDataLoading(false);
      } catch (err) {
        if (!cancelled) { setDataError(err.message || "Failed to load data."); setDataLoading(false); }
      }
    })();
    return () => { cancelled = true; };
  }, [user?.email]);

  // Restore an existing sign-in when the page is reopened or refreshed
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const { data } = await supabase.auth.getSession();
        const em = data?.session?.user?.email;
        if (em) {
          const p = await loadProfile(em);
          if (alive && p) handleLogin(p);
        }
      } catch (e) { /* show the login screen */ }
      if (alive) setAuthChecked(true);
    })();
    const { data: sub } = supabase.auth.onAuthStateChange(event => {
      if (event === "SIGNED_OUT") setUser(null);
    });
    return () => { alive = false; sub?.subscription?.unsubscribe(); };
  }, []);

  // Restrict workers to their allowed views
  const defaultView = user?.role === "manager" ? "dashboard" : user?.role === "associate_broker" ? "search" : "clients";

  const activeNav = ["dashboard","clients","orgs","deals","search","settings","workers","categories","location","lenders","form"].includes(view) ? (["categories","location","lenders","form"].includes(view) ? "search" : view) : "search";

  const navigate = id => {
    setSidebarOpen(false);
    // Workers cannot access dashboard or settings
    if (user?.role !== "manager" && (id === "dashboard" || id === "settings" || id === "workers")) return;
    // Associate brokers can only access lenders
    if (user?.role === "associate_broker" && (id === "clients" || id === "orgs" || id === "deals")) return;
    if (id === "dashboard") setView("dashboard");
    else if (id === "clients") setView("clients");
    else if (id === "orgs") setView("orgs");
    else if (id === "deals") setView("deals");
    else if (id === "search") setView("search");
    else if (id === "workers") setView("workers");
    else if (id === "settings") setView("settings");
    else setView("search");
  };

  // Lender handlers
  const handleCategorySelect = cat => { setSelectedCategory(cat); setView("location"); };
  const handleLocationSelect  = loc => { setSelectedLocation(loc); setView("lenders"); };
  const handleLenderEdit      = l   => { setEditingLender({ ...l }); setFormMode("edit"); setView("form"); };
  const handleLenderAdd       = ()  => { setEditingLender(null); setFormMode("add"); setView("form"); };

  const handleLenderDelete = async id => {
    setLenders(ls => ls.filter(l => l.id !== id)); // optimistic
    const { error } = await supabase.from("lenders").delete().eq("id", id);
    if (error) alert("Failed to delete lender: " + error.message);
  };

  const handleLenderSave = async form => {
    if (!form.name) { alert("Bank / Institution name is required."); return; }
    const cleanedForm = {
      ...form,
      rate:    parseFloat(form.rate)  || 0,
      minLoan: parseInt(form.minLoan) || 0,
      maxLoan: parseInt(form.maxLoan) || 0,
    };
    let saved;
    if (formMode === "edit") {
      saved = { ...cleanedForm, id: editingLender.id, createdBy: editingLender.createdBy || cleanedForm.createdBy };
      setLenders(ls => ls.map(l => l.id === editingLender.id ? saved : l));
    } else {
      saved = { ...cleanedForm, id: crypto.randomUUID(), createdBy: cleanedForm.createdBy || user?.name || "" };
      setLenders(ls => [...ls, saved]);
      setSelectedCategory(cleanedForm.category || selectedCategory);
      setSelectedLocation(cleanedForm.location  || "All Locations");
    }
    setEditingLender(null);
    setFormMode(null);
    setView("search");

    // Save to Supabase. upsertResilient automatically drops any column
    // Postgres rejects (missing column, or wrong type like a name landing
    // in a uuid field) and retries — so the lender always saves with
    // whatever columns the table can actually accept.
    const { error } = await upsertResilient("lenders", toDbLender(saved));
    if (error) alert("Saved locally, but failed to sync to the database: " + error);
  };

  // Client handlers
  const handleClientSave = async form => {
    let saved;
    const isEdit = !!editingClient;
    if (isEdit) {
      saved = { ...form, id: editingClient.id, createdAt: editingClient.createdAt, createdBy: editingClient.createdBy };
      setClients(cs => cs.map(c => c.id === editingClient.id ? saved : c));
    } else {
      saved = { ...form, id: newNumericId(), createdAt: new Date().toISOString().slice(0, 10), createdBy: user?.name || "" };
      setClients(cs => [...cs, saved]);
    }
    setClientFormOpen(false);
    setEditingClient(null);
    // If opened from OrgForm or DealForm "Add New Contact", fire callback and re-open parent
    if (addContactInline) {
      addContactInline.callback(saved);
      setAddContactInline(null);
      // Re-open whichever parent triggered this
      if (addOrgInline === null && !orgFormOpen) {
        setDealFormOpen(true);
      } else {
        setOrgFormOpen(true);
      }
    }
    const { error } = await upsertResilient("clients", toDbClient(saved));
    if (error) alert("Saved locally, but failed to sync to the database: " + error);
  };
  const handleClientEdit   = c  => { setEditingClient(c); setClientFormOpen(true); };

  const handleClientDelete = async id => {
    setClients(cs => cs.filter(c => c.id !== id)); // optimistic
    const { error } = await supabase.from("clients").delete().eq("id", id);
    if (error) alert("Failed to delete contact: " + error.message);
  };

  const handleStageChange = async (id, stage) => {
    setClients(cs => cs.map(c => c.id === id ? { ...c, dealStage: stage } : c));
    const { error } = await supabase.from("clients").update({ deal_stage: stage }).eq("id", id);
    if (error) alert("Failed to update stage: " + error.message);
  };

  // Worker handlers
  const saveWorkerSecure = w => supabase.rpc("manager_save_worker", {
    p_id: w.id, p_name: w.name, p_email: w.email, p_password: w.password || "",
    p_role: w.role || "worker", p_commission: w.commission || "",
    p_phone: w.phone ?? "", p_two_step: w.two_step || "email",
  });

  const handleAddWorker = async w => {
    const { error } = await saveWorkerSecure(w);
    if (error) { alert("Failed to add team member: " + error.message); return; }
    setWorkers(ws => [...ws, { ...w, password: "" }]);
  };

  const handleDeleteWorker = async id => {
    const { error } = await supabase.rpc("manager_delete_worker", { p_id: id });
    if (error) { alert("Failed to delete team member: " + error.message); return; }
    setWorkers(ws => ws.filter(w => w.id !== id));
  };

  const handleUpdateWorker = async w => {
    const { error } = await saveWorkerSecure(w);
    if (error) { alert("Failed to update team member: " + error.message); return; }
    setWorkers(ws => ws.map(x => x.id === w.id ? { ...w, password: "" } : x));
  };

  // Org handlers
  const handleOrgSave = async form => {
    let saved;
    if (editingOrg) {
      saved = { ...form, id: editingOrg.id, createdBy: editingOrg.createdBy };
      setOrgs(os => os.map(o => o.id === editingOrg.id ? saved : o));
    } else {
      saved = { ...form, id: newNumericId(), createdBy: user?.name || "" };
      setOrgs(os => [...os, saved]);
    }
    setOrgFormOpen(false); setEditingOrg(null);
    // Fire callback if opened inline from DealForm
    if (addOrgInline) {
      addOrgInline.callback(saved);
      setAddOrgInline(null);
      setDealFormOpen(true);
    }
    const { error } = await upsertResilient("orgs", toDbOrg(saved));
    if (error) alert("Saved locally, but failed to sync to the database: " + error);
  };
  const handleOrgEdit = o => { setEditingOrg(o); setOrgFormOpen(true); };

  const handleOrgDelete = async id => {
    setOrgs(os => os.filter(o => o.id !== id)); // optimistic
    const { error } = await supabase.from("orgs").delete().eq("id", id);
    if (error) alert("Failed to delete organization: " + error.message);
  };

  // Deal handlers
  const handleDealSave = async form => {
    let saved;
    if (editingDeal) {
      saved = { ...form, id: editingDeal.id, createdAt: editingDeal.createdAt };
      setDeals(ds => ds.map(d => d.id === editingDeal.id ? saved : d));
    } else {
      saved = { ...form, id: newNumericId(), createdAt: new Date().toISOString().slice(0, 10), createdBy: form.createdBy || user?.name || "" };
      setDeals(ds => [...ds, saved]);
    }
    setDealFormOpen(false); setEditingDeal(null);
    const { error } = await upsertResilient("deals", toDbDeal(saved));
    if (error) alert("Saved locally, but failed to sync to the database: " + error);
  };
  const handleDealEdit = d => { setEditingDeal(d); setDealFormOpen(true); };

  const handleDealDelete = async id => {
    setDeals(ds => ds.filter(d => d.id !== id)); // optimistic
    const { error } = await supabase.from("deals").delete().eq("id", id);
    if (error) alert("Failed to delete deal: " + error.message);
  };

  // Deal stage change (used in DealsView pipeline drag/click)
  const handleDealStageChange = async (id, stage) => {
    setDeals(ds => ds.map(d => d.id === id ? { ...d, dealStage: stage } : d));
    const { error } = await supabase.from("deals").update({ deal_stage: stage }).eq("id", id);
    if (error) alert("Failed to update deal stage: " + error.message);
  };

  // Mark a single deal as paid for a given worker
  const handlePayDeal = async (dealId, workerName) => {
    const deal = deals.find(d => d.id === dealId);
    if (!deal) return;
    const updatedPaidWorkers = { ...(deal.paidWorkers || {}), [workerName]: true };
    setDeals(ds => ds.map(d => d.id === dealId ? { ...d, paidWorkers: updatedPaidWorkers } : d));
    const { error } = await supabase.from("deals").update({ paid_workers: updatedPaidWorkers }).eq("id", dealId);
    if (error) alert("Failed to mark deal as paid: " + error.message);
  };

  // Mark several deals as paid for a given worker (bulk "pay all")
  const handlePayAllDeals = async (dealIds, workerName) => {
    const updates = deals
      .filter(d => dealIds.includes(d.id))
      .map(d => ({ id: d.id, paidWorkers: { ...(d.paidWorkers || {}), [workerName]: true } }));

    setDeals(ds => ds.map(d => {
      const match = updates.find(u => u.id === d.id);
      return match ? { ...d, paidWorkers: match.paidWorkers } : d;
    }));

    const results = await Promise.all(
      updates.map(u => supabase.from("deals").update({ paid_workers: u.paidWorkers }).eq("id", u.id))
    );
    const failed = results.find(r => r.error);
    if (failed) alert("Failed to mark some deals as paid: " + failed.error.message);
  };

  const handleLogin = loggedInUser => {
    setDataLoading(true);
    setUser(loggedInUser);
    if (loggedInUser.role === "manager") setView("dashboard");
    else if (loggedInUser.role === "associate_broker") setView("search");
    else setView("clients");
  };

  // The old address has been retired: send people to the new one
  if (typeof window !== "undefined" && window.location.hostname === "pcbgroup.vercel.app") return (
    <div style={{
      minHeight: "100vh", background: C.charcoal, display: "flex", flexDirection: "column",
      alignItems: "center", justifyContent: "center", gap: 18, padding: 28, textAlign: "center", fontFamily: "Georgia, serif",
    }}>
      <div style={{ color: C.ivory, fontSize: 15, lineHeight: 1.6, maxWidth: 420 }}>
        This address has moved. Please use the new PCB Group portal address below.
      </div>
      <a href="https://portal.pcgroupny.com" style={{
        background: C.goldDark, color: C.charcoal, padding: "14px 24px", borderRadius: 10,
        textDecoration: "none", fontWeight: "bold", letterSpacing: 2, fontSize: 12,
      }}>GO TO portal.pcgroupny.com</a>
    </div>
  );

  if (splash) return (
    <>
      <GlobalStyles />
      <SplashScreen onEnter={() => setSplash(false)} />
    </>
  );

  if (!user && resetToken) return (
    <ResetPasswordScreen token={resetToken} onDone={() => {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
      setResetToken("");
    }} />
  );

  if (dataLoading || (!authChecked && !user)) return (
    <>
      <GlobalStyles />
      <div style={{
        minHeight: "100vh", background: C.charcoal, display: "flex",
        flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 16,
      }}>
        <PCBLogo size={100} darkBg />
        <div style={{ color: C.ivoryDark, fontSize: 11, letterSpacing: 2 }}>Loading your data…</div>
      </div>
    </>
  );

  if (dataError) return (
    <>
      <GlobalStyles />
      <div style={{
        minHeight: "100vh", background: C.charcoal, display: "flex",
        flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 14, padding: 24, textAlign: "center",
      }}>
        <div style={{ fontSize: 32 }}>⚠️</div>
        <div style={{ color: "white", fontSize: 14, maxWidth: 420, lineHeight: 1.6 }}>
          Couldn't connect to the database.<br />
          <span style={{ color: C.ivoryDark, fontSize: 12 }}>{dataError}</span>
        </div>
        <div style={{ color: "#888", fontSize: 11, maxWidth: 420, lineHeight: 1.6 }}>
          Check that supabaseClient.js has the correct URL/key, and that the tables exist with the row-level-security policies applied.
        </div>
      </div>
    </>
  );

  if (!user) return (
    <>
      <GlobalStyles />
      <LoginScreen onLogin={handleLogin} />
    </>
  );

  const renderMain = () => {
    switch (view) {
      case "form":
        return <LenderForm initial={editingLender} defaultCategory={selectedCategory} defaultLocation={selectedLocation}
          onSave={handleLenderSave} onCancel={() => setView("search")} currentUser={user} allLenders={lenders} />;
      case "search":
        return <SearchView lenders={lenders} onEdit={handleLenderEdit} onDelete={handleLenderDelete} onAdd={handleLenderAdd} />;
      case "lenders":
        return <LenderList lenders={lenders} category={selectedCategory} location={selectedLocation}
          onEdit={handleLenderEdit} onDelete={handleLenderDelete} onAdd={handleLenderAdd} onBack={() => setView("location")} />;
      case "location":
        return <LocationSelect category={selectedCategory} lenders={lenders} onSelect={handleLocationSelect} onAdd={handleLenderAdd} />;
      case "categories":
        return <CategorySelect onSelect={handleCategorySelect} />;
      case "clients":
        return <ClientsView clients={clients} onAdd={() => { setEditingClient(null); setClientFormOpen(true); }}
          onEdit={handleClientEdit} onDelete={handleClientDelete} />;
      case "orgs":
        return <OrgsView orgs={orgs} onAdd={() => { setEditingOrg(null); setOrgFormOpen(true); }}
          onEdit={handleOrgEdit} onDelete={handleOrgDelete} />;
      case "deals":
        return <DealsView deals={deals} clients={clients} orgs={orgs}
          onAdd={() => { setEditingDeal(null); setDealFormOpen(true); }}
          onEdit={handleDealEdit} onDelete={handleDealDelete} onStageChange={handleDealStageChange} />;
      case "settings":
        if (user.role !== "manager") { setView("clients"); return null; }
        return <SettingsView workers={workers} onAddWorker={handleAddWorker} onDeleteWorker={handleDeleteWorker} onUpdateWorker={handleUpdateWorker} />;
      case "workers":
        if (user.role !== "manager") { setView("clients"); return null; }
        return <WorkersView deals={deals} workers={workers}
          onPayDeal={handlePayDeal}
          onPayAllDeals={handlePayAllDeals}
        />;
      default:
        if (user.role === "associate_broker") return <SearchView lenders={lenders} onEdit={handleLenderEdit} onDelete={handleLenderDelete} onAdd={handleLenderAdd} />;
        if (user.role !== "manager") return <ClientsView clients={clients} onAdd={() => { setEditingClient(null); setClientFormOpen(true); }}
          onEdit={handleClientEdit} onDelete={handleClientDelete} />;
        return <Dashboard lenders={lenders} clients={clients} deals={deals} user={user} onCategorySelect={handleCategorySelect} onNavigate={navigate} />;
    }
  };

  return (
    <>
      <GlobalStyles />
      <div style={{ fontFamily: "Georgia, serif", background: C.bg, minHeight: "100vh", overflowX: "hidden" }}>
        <Header user={user} onLogout={async () => { await supabase.auth.signOut(); setUser(null); setWorkers([]); setClients([]); setOrgs([]); setDeals([]); setLenders([]); }} onHome={() => setView(defaultView)}
          onMenuToggle={() => setSidebarOpen(v => !v)} sidebarOpen={sidebarOpen} />

        <Sidebar activeNav={activeNav} onNavigate={navigate}
          isOpen={sidebarOpen} onClose={() => setSidebarOpen(false)} userRole={user.role} />

        <main style={{ minHeight: "calc(100vh - 58px)", paddingBottom: 24, width: "100%", overflowX: "hidden" }}>
          {renderMain()}
        </main>



        {clientFormOpen && (
          <Modal onClose={() => { setClientFormOpen(false); setEditingClient(null); }} maxWidth={640}>
            <ClientForm
              initial={editingClient}
              onSave={handleClientSave}
              onCancel={() => { setClientFormOpen(false); setEditingClient(null); }}
            />
          </Modal>
        )}
        {orgFormOpen && (
          <Modal onClose={() => { setOrgFormOpen(false); setEditingOrg(null); }} maxWidth={700}>
            <OrgForm
              initial={editingOrg}
              clients={clients}
              onSave={handleOrgSave}
              onCancel={() => { setOrgFormOpen(false); setEditingOrg(null); }}
              onAddNewContact={(prefillName, cb) => {
                // Pause OrgForm, open ClientForm pre-filled
                setOrgFormOpen(false);
                setAddContactInline({ prefillName, callback: cb });
                setEditingClient({ fullName: prefillName, phone:"", email:"", address:"",
                  notes:"", _isNew:true });
                setClientFormOpen(true);
              }}
            />
          </Modal>
        )}
        {dealFormOpen && (
          <Modal onClose={() => { setDealFormOpen(false); setEditingDeal(null); }} maxWidth={640}>
            <DealForm
              initial={editingDeal}
              clients={clients}
              orgs={orgs}
              currentUser={user}
              onSave={handleDealSave}
              onCancel={() => { setDealFormOpen(false); setEditingDeal(null); }}
              onAddNewContact={(prefillName, cb) => {
                setDealFormOpen(false);
                setAddContactInline({ prefillName, callback: cb });
                setEditingClient({ fullName: prefillName, phones:[{number:"",tag:"Work"}], emails:[""], address:"", notes:"", _isNew:true });
                setClientFormOpen(true);
              }}
              onAddNewOrg={(prefillName, cb) => {
                setDealFormOpen(false);
                setAddOrgInline({ prefillName, callback: cb });
                setEditingOrg({ name: prefillName, sponsor:"", sponsor2:"", officeContact:"", mgmtContact:"", assistance:"", loanOfficer:"", address:"", entityType:"LLC", phones:[{number:"",tag:"Work"}], emails:[""], _isNew:true });
                setOrgFormOpen(true);
              }}
            />
          </Modal>
        )}
      </div>
    </>
  );
  }
