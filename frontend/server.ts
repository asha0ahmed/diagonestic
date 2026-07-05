import express from "express";
import path from "path";
import fs from "fs";
import multer from "multer";
import rateLimit from "express-rate-limit";
import session from "express-session";
import bcrypt from "bcryptjs";
import { v4 as uuidv4 } from "uuid";
import { createServer as createViteServer } from "vite";
import dotenv from "dotenv";
import { db, UPLOADS_DIR } from "./db";

dotenv.config();

const app = express();
const PORT = 3000;

app.use(express.json());

// Sessions — used to remember that an operator is logged in.
// NOTE: SESSION_SECRET must be set in production and should be a long random string.
if (!process.env.SESSION_SECRET) {
  throw new Error(
    "Missing required environment variable SESSION_SECRET. Please set SESSION_SECRET to a long random string before starting the server."
  );
}
app.use(
  session({
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      maxAge: 1000 * 60 * 60 * 8, // 8 hours
    },
  })
);

// Small helper: blocks a request unless the operator is logged in.
function requireAdminAuth(req: any, res: any, next: any) {
  if (req.session && req.session.adminUsername) {
    return next();
  }
  return res.status(401).json({ error: "Please log in to do that." });
}

// Rate limiting for login to prevent repeated password guessing.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10,
  message: {
    error: "Too many login attempts. Please wait 15 minutes before trying again.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// API: Health probe required by the hosting platform
app.get("/api/health", (req, res) => {
  res.json({ status: "ok" });
});

// API: Operator login
app.post("/api/login", loginLimiter, (req, res) => {
  const { username, password } = req.body;

  if (!username || !password) {
    return res.status(400).json({ error: "Username and password are required." });
  }

  const user = db
    .prepare("SELECT * FROM admin_users WHERE username = ?")
    .get(username) as any;

  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    return res.status(401).json({ error: "Incorrect username or password." });
  }

  (req.session as any).adminUsername = user.username;
  res.json({ success: true });
});

// API: Operator logout
app.post("/api/logout", (req, res) => {
  req.session.destroy(() => {
    res.json({ success: true });
  });
});

// Page: the operator upload form — only loads if logged in, otherwise
// bounces to the login page.
app.get("/admin-upload.html", (req, res) => {
  if (!(req.session as any)?.adminUsername) {
    return res.redirect("/admin-login.html");
  }

  const filePath =
    process.env.NODE_ENV === "production"
      ? path.join(process.cwd(), "dist", "admin-upload.html")
      : path.join(process.cwd(), "admin-upload.html");

  res.sendFile(filePath);
});

// Page: the admin dashboard — only loads if logged in.
app.get("/admin-dashboard.html", (req, res) => {
  if (!(req.session as any)?.adminUsername) {
    return res.redirect("/admin-login.html");
  }

  const filePath =
    process.env.NODE_ENV === "production"
      ? path.join(process.cwd(), "dist", "admin-dashboard.html")
      : path.join(process.cwd(), "admin-dashboard.html");

  res.sendFile(filePath);
});

// API: List every uploaded report, newest first. Used by admin-dashboard.html.
app.get("/api/reports", requireAdminAuth, (req, res) => {
  const reports = db
    .prepare("SELECT * FROM reports ORDER BY created_at DESC")
    .all();

  res.json(reports);
});

// Configure where uploaded report files get saved on disk.
// Every uploaded file gets a random secure token as its filename,
// so nobody can guess one report's link from another's.
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, UPLOADS_DIR);
  },
  filename: (req, file, cb) => {
    const token = uuidv4();
    // Stash the token on the request so our route handler below can reuse
    // the exact same token for both the filename and the database row.
    (req as any).reportToken = token;
    const ext = path.extname(file.originalname);
    cb(null, `${token}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: 20 * 1024 * 1024, // 20 MB
  },
  fileFilter: (req, file, cb) => {
    const allowedExtensions = [".pdf", ".jpg", ".jpeg", ".png"];
    const ext = path.extname(file.originalname).toLowerCase();
    if (!allowedExtensions.includes(ext)) {
      return cb(new Error("Only PDF, JPG, JPEG, and PNG files are allowed."));
    }
    cb(null, true);
  },
});

// API: Operator uploads a new patient report — now requires login.
function isValidPhone(phone: string) {
  const normalized = phone.replace(/\D/g, "");
  return /^[0-9]{10,15}$/.test(normalized);
}

app.post("/api/reports", requireAdminAuth, upload.single("file"), (req, res) => {
  const { patientName, phone, date, reportId } = req.body;
  const file = req.file;
  const token = (req as any).reportToken;

  if (!patientName || !phone || !date || !token) {
    return res.status(400).json({
      error: "Patient name, phone number, and test date are required. A valid file upload is also required.",
    });
  }

  if (!isValidPhone(phone)) {
    return res.status(400).json({
      error: "Phone number must contain only digits and be 10 to 15 characters long.",
    });
  }

  if (!file) {
    return res.status(400).json({
      error: "A valid file upload is required. Please attach a PDF, JPG, JPEG, or PNG file under 20MB.",
    });
  }

  const insert = db.prepare(`
    INSERT INTO reports (token, report_id, patient_name, patient_phone, test_date, file_path, original_filename)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  insert.run(token, reportId || null, patientName, phone, date, file.filename, file.originalname);

  const link = `${req.protocol}://${req.get("host")}/report/${token}`;

  res.json({
    success: true,
    token,
    link,
    message: "Report uploaded successfully.",
  });
});

// API: Patient-facing lookup by secure token. This is what report-view.html
// calls on load. The token (an unguessable random UUID) is the only
// credential required to view a report — the same trust model as any
// private share link. Every successful lookup counts as a "view" and is
// logged to report_events for the tracking/history page.
app.get("/api/reports/:token", (req, res) => {
  const { token } = req.params;

  const report = db
    .prepare("SELECT * FROM reports WHERE token = ?")
    .get(token) as any;

  if (!report) {
    return res.status(404).json({ error: "No report found for this link." });
  }

  db.prepare(
    "UPDATE reports SET view_count = view_count + 1, last_viewed_at = datetime('now') WHERE id = ?"
  ).run(report.id);
  db.prepare(
    "INSERT INTO report_events (report_id, event_type) VALUES (?, 'view')"
  ).run(report.id);

  res.json({
    patientName: report.patient_name,
    phone: report.patient_phone,
    testDate: report.test_date,
    originalFilename: report.original_filename,
    createdAt: report.created_at,
    fileUrl: `/api/reports/${token}/file`,
  });
});

// API: Streams the actual uploaded file for viewing or downloading.
// Every hit here is logged as a "download" event, separate from "view"
// events above, so the tracking page can show both numbers.
app.get("/api/reports/:token/file", (req, res) => {
  const { token } = req.params;

  const report = db
    .prepare("SELECT * FROM reports WHERE token = ?")
    .get(token) as any;

  if (!report) {
    return res.status(404).send("No report found for this link.");
  }

  const filePath = path.join(UPLOADS_DIR, report.file_path);

  if (!fs.existsSync(filePath)) {
    return res.status(404).send("This report's file is missing from storage.");
  }

  db.prepare(
    "UPDATE reports SET download_count = download_count + 1 WHERE id = ?"
  ).run(report.id);
  db.prepare(
    "INSERT INTO report_events (report_id, event_type) VALUES (?, 'download')"
  ).run(report.id);

  res.sendFile(filePath, {
    headers: {
      // "inline" lets browsers preview PDFs/images directly; the page's
      // own Download button still forces a save via the `download` attribute.
      "Content-Disposition": `inline; filename="${report.original_filename}"`,
    },
  });
});

// Page: the patient-facing report viewer. The :token is read client-side
// (report-view.html calls the API above), so this route just needs to
// serve the same static HTML file no matter what token is in the URL.
app.get("/report/:token", (req, res) => {
  const reportPagePath =
    process.env.NODE_ENV === "production"
      ? path.join(process.cwd(), "dist", "report-view.html")
      : path.join(process.cwd(), "report-view.html");

  res.sendFile(reportPagePath);
});

// Configure Express to serve static assets and set up development/production runtime
async function initializeServer() {
  if (process.env.NODE_ENV !== "production") {
    // In development, let Vite handle the request routing and asset serving
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    // In production, serve the static compiled dist directory
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Diagnostic Center web app server running on http://localhost:${PORT}`);
  });
}

initializeServer();