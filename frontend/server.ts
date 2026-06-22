import express from "express";
import path from "path";
import multer from "multer";
import { v4 as uuidv4 } from "uuid";
import { createServer as createViteServer } from "vite";
import dotenv from "dotenv";
import { db, UPLOADS_DIR } from "./db";

dotenv.config();

const app = express();
const PORT = 3000;

app.use(express.json());

// API: Health probe required by the hosting platform
app.get("/api/health", (req, res) => {
  res.json({ status: "ok" });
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

const upload = multer({ storage });

// API: Operator uploads a new patient report
app.post("/api/reports", upload.single("file"), (req, res) => {
  const { patientName, phone, date } = req.body;
  const file = req.file;
  const token = (req as any).reportToken;

  if (!patientName || !phone || !date || !file || !token) {
    return res.status(400).json({
      error: "Patient name, phone number, test date, and a file are all required.",
    });
  }

  const insert = db.prepare(`
    INSERT INTO reports (token, patient_name, patient_phone, test_date, file_path, original_filename)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  insert.run(token, patientName, phone, date, file.filename, file.originalname);

  const link = `${req.protocol}://${req.get("host")}/report/${token}`;

  res.json({
    success: true,
    token,
    link,
    message: "Report uploaded successfully.",
  });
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