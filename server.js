const path = require("path");
require("dotenv").config({
  path: path.join(__dirname, ".env"),
  override: true,
});

const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const multer = require("multer");
const fs = require("fs");
const crypto = require("crypto");
const nodemailer = require("nodemailer");
const { MongoClient } = require("mongodb");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" },
  maxHttpBufferSize: 50 * 1024 * 1024,
});

const PORT = process.env.PORT || 3000;
const MONGO_URI = (process.env.MONGO_URI || "").trim();
const DB_NAME = (process.env.DB_NAME || "chat_app_db").trim();
const EMAIL_USER = (process.env.EMAIL_USER || "").trim();
const EMAIL_PASS = (process.env.EMAIL_PASS || "").trim();
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || "")
  .trim()
  .replace(/^["']|["']$/g, "");

const UPLOAD_DIR = path.join(__dirname, "public", "uploads");
const DATA_DIR = path.join(__dirname, "data");
const LOCAL_STORE_FILE = path.join(DATA_DIR, "store.json");

if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

app.use(express.json({ limit: "10mb" }));
app.use(express.static(path.join(__dirname, "public")));

/* ══ EMAIL OTP ══ */
const mailTransporter = nodemailer.createTransport({
  service: "gmail",
  auth: { user: EMAIL_USER, pass: EMAIL_PASS },
});

async function sendOtpEmail(toEmail, otpCode, purposeText) {
  console.log(
    `🔑 [OTP LOG] Email: ${toEmail} | Mã OTP (${purposeText}): ${otpCode}`,
  );
  if (!EMAIL_USER || !EMAIL_PASS) {
    throw new Error(
      "Chưa cấu hình EMAIL_USER và EMAIL_PASS trong tệp .env của máy chủ.",
    );
  }
  await mailTransporter.sendMail({
    from: `"CHAT - Connect Humans Anywhere Together" <${EMAIL_USER}>`,
    to: toEmail,
    subject: `[CHAT] Mã xác thực OTP (${purposeText})`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;padding:24px;border:1px solid #e1e4ea;border-radius:12px;">
        <h2 style="color:#0068ff;margin-top:0;">CHAT - Connect Humans Anywhere Together</h2>
        <p>Mã xác thực OTP để <b>${purposeText}</b> của bạn là:</p>
        <div style="font-size:28px;font-weight:bold;letter-spacing:6px;color:#081c36;background:#f0f7ff;padding:14px;text-align:center;border-radius:8px;margin:16px 0;">
          ${otpCode}
        </div>
        <p style="color:#7589a3;font-size:13px;">Mã có hiệu lực trong 5 phút.</p>
      </div>
    `,
  });
}

/* ══ UPLOAD TỆP & HÌNH ẢNH ══ */
const storage = multer.diskStorage({
  destination: (_, __, cb) => cb(null, UPLOAD_DIR),
  filename: (_, file, cb) => {
    const ext = path.extname(file.originalname || "");
    cb(null, `${Date.now()}-${crypto.randomBytes(5).toString("hex")}${ext}`);
  },
});

const upload = multer({ storage, limits: { fileSize: 50 * 1024 * 1024 } });

app.post("/upload", upload.single("file"), (req, res) => {
  if (!req.file)
    return res.status(400).json({ error: "Không nhận được tệp tải lên." });
  const mime = req.file.mimetype || "";
  let type = "file";
  if (mime.startsWith("image/")) type = "image";
  else if (mime.startsWith("video/")) type = "video";

  return res.json({
    url: `/uploads/${req.file.filename}`,
    originalName: req.file.originalname,
    size: req.file.size,
    mime,
    type,
  });
});

/* ══ TÍCH HỢP 3 TÍNH NĂNG AI (GEMINI) ══ */
async function askGeminiAI(systemInstruction, userPrompt) {
  if (!GEMINI_API_KEY) {
    throw new Error(
      `Máy chủ chưa nhận được GEMINI_API_KEY. Hãy kiểm tra tệp .env tại: ${path.join(__dirname, ".env")} rồi khởi động lại server.`,
    );
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`;
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents: [{ role: "user", parts: [{ text: userPrompt }] }],
      generationConfig: { temperature: 0.7, maxOutputTokens: 800 },
    }),
  });
  const data = await resp.json();
  if (!resp.ok) {
    throw new Error(data.error?.message || "Lỗi kết nối dịch vụ Gemini AI.");
  }
  return (
    data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ||
    "AI không có phản hồi."
  );
}

// Tính năng AI 2: Gợi ý 3 câu trả lời nhanh (Smart Reply)
app.post("/ai/smart-reply", async (req, res) => {
  try {
    const token = String(req.body.token || "");
    const username = activeTokens.get(token);
    if (!username) return res.status(401).json({ error: "Chưa đăng nhập." });

    const { roomType, targetId } = req.body;
    const rawList =
      roomType === "dm"
        ? dmHistory[dmKey(username, targetId)] || []
        : groupHistory[targetId] || [];

    const recentText = rawList
      .filter(
        (m) =>
          (m.type === "dm" || m.type === "group") &&
          !m.recalled &&
          m.message &&
          m.sender !== "AI_BOT",
      )
      .slice(-8)
      .map((m) => `${getDisplayNameOf(m.sender)}: ${m.message}`)
      .join("\n");

    if (!recentText) return res.json({ suggestions: [] });

    const sysPrompt =
      "Bạn là trợ lý gợi ý trả lời tin nhắn tiếng Việt tự nhiên, ngắn gọn. Dựa vào lịch sử hội thoại, hãy đưa ra đúng 3 gợi ý câu trả lời tiếp theo cho người dùng hiện tại. Trả về duy nhất 3 dòng, mỗi dòng 1 câu ngắn (tối đa 12 từ), không đánh số thứ tự, không giải thích thêm.";
    const replyRaw = await askGeminiAI(
      sysPrompt,
      `Người dùng hiện tại: ${getDisplayNameOf(username)}\nHội thoại:\n${recentText}`,
    );

    const suggestions = replyRaw
      .split("\n")
      .map((s) => s.replace(/^[-*•\d.)\s]+/, "").trim())
      .filter(Boolean)
      .slice(0, 3);

    return res.json({ suggestions });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Tính năng AI 3: Tóm tắt nội dung cuộc trò chuyện
app.post("/ai/summarize", async (req, res) => {
  try {
    const token = String(req.body.token || "");
    const username = activeTokens.get(token);
    if (!username) return res.status(401).json({ error: "Chưa đăng nhập." });

    const { roomType, targetId } = req.body;
    const rawList =
      roomType === "dm"
        ? dmHistory[dmKey(username, targetId)] || []
        : groupHistory[targetId] || [];

    const msgs = rawList
      .filter(
        (m) =>
          (m.type === "dm" || m.type === "group") &&
          !m.recalled &&
          m.message &&
          m.sender !== "AI_BOT",
      )
      .slice(-45)
      .map((m) => `${getDisplayNameOf(m.sender)}: ${m.message}`)
      .join("\n");

    if (!msgs) {
      return res.json({
        summary: "Cuộc trò chuyện chưa có đủ nội dung tin nhắn để tóm tắt.",
      });
    }

    const sysPrompt =
      "Bạn là trợ lý tóm tắt hội thoại chuyên nghiệp bằng tiếng Việt. Hãy tóm tắt ngắn gọn, súc tích các ý chính, quyết định quan trọng hoặc công việc cần làm trong đoạn hội thoại dưới đây bằng gạch đầu dòng rõ ràng.";
    const summary = await askGeminiAI(sysPrompt, msgs);
    return res.json({ summary });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/* ══ DỮ LIỆU & LƯU TRỮ ══ */
let mongoClient = null;
let db = null;

let usersData = {};
let groups = {};
let dmHistory = {};
let groupHistory = {};
let pinnedMessages = {};

const pendingRegOtps = new Map();
const pendingForgotOtps = new Map();
const activeTokens = new Map();
const onlineSockets = new Map();
const socketToUser = new Map();

function genId(prefix = "id") {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
}

function genInviteCode() {
  return crypto.randomBytes(3).toString("hex").toUpperCase();
}

function hashPassword(pw) {
  return crypto.createHash("sha256").update(String(pw)).digest("hex");
}

function isValidPassword(pw) {
  return (
    typeof pw === "string" &&
    pw.length >= 6 &&
    /[a-z]/.test(pw) &&
    /[A-Z]/.test(pw)
  );
}

function dmKey(a, b) {
  return "dm__" + [a, b].sort().join("__");
}

function groupKey(id) {
  return "group__" + id;
}

function getDisplayNameOf(username) {
  if (username === "AI_BOT") return "Trợ lý AI";
  const u = usersData[username];
  if (!u) return username;
  return u.profile?.displayName && u.profile.displayName.trim()
    ? u.profile.displayName.trim()
    : u.username;
}

function publicProfile(username) {
  const u = usersData[username];
  if (!u)
    return {
      username,
      displayName: username,
      phone: "",
      avatar: "",
      dob: "",
      job: "",
      location: "",
      bio: "",
    };
  return {
    username: u.username,
    displayName: getDisplayNameOf(username),
    phone: u.phone || "",
    avatar: u.profile?.avatar || "",
    dob: u.profile?.dob || "",
    job: u.profile?.job || "",
    location: u.profile?.location || "",
    bio: u.profile?.bio || "",
  };
}

function allProfilesMap() {
  const out = {};
  Object.keys(usersData).forEach((uname) => {
    out[uname] = publicProfile(uname);
  });
  return out;
}

function getUserGroups(username) {
  return Object.values(groups).filter(
    (g) => Array.isArray(g.members) && g.members.includes(username),
  );
}

function getVisibleOnlineUsers() {
  const visible = [];
  for (const [uname] of onlineSockets.entries()) {
    const priv = usersData[uname]?.privacy;
    if (!priv || priv.showOnline !== false) visible.push(uname);
  }
  return visible;
}

function broadcastOnlineUsers() {
  io.emit("online_users_snapshot", getVisibleOnlineUsers());
}

async function saveLocalSnapshot() {
  const payload = {
    usersData,
    groups,
    dmHistory,
    groupHistory,
    pinnedMessages,
  };
  await fs.promises.writeFile(
    LOCAL_STORE_FILE,
    JSON.stringify(payload, null, 2),
    "utf8",
  );
}

async function persistUser(username) {
  if (db) {
    await db
      .collection("users")
      .updateOne({ username }, { $set: usersData[username] }, { upsert: true });
  } else {
    await saveLocalSnapshot();
  }
}

async function deleteUserFromStorage(username) {
  if (db) {
    await db.collection("users").deleteOne({ username });
  } else {
    await saveLocalSnapshot();
  }
}

async function persistGroup(groupId) {
  if (db) {
    await db
      .collection("groups")
      .updateOne({ id: groupId }, { $set: groups[groupId] }, { upsert: true });
  } else {
    await saveLocalSnapshot();
  }
}

async function deleteGroupFromStorage(groupId) {
  if (db) {
    await db.collection("groups").deleteOne({ id: groupId });
  } else {
    await saveLocalSnapshot();
  }
}

async function persistMessage(roomKey, msg) {
  if (db) {
    await db
      .collection("messages")
      .updateOne(
        { roomKey, id: msg.id },
        { $set: { roomKey, ...msg } },
        { upsert: true },
      );
  } else {
    await saveLocalSnapshot();
  }
}

async function persistPin(roomKey) {
  if (db) {
    await db
      .collection("pins")
      .updateOne(
        { roomKey },
        { $set: { roomKey, pinnedMessage: pinnedMessages[roomKey] || null } },
        { upsert: true },
      );
  } else {
    await saveLocalSnapshot();
  }
}

async function loadDatabase() {
  if (MONGO_URI) {
    try {
      mongoClient = new MongoClient(MONGO_URI);
      await mongoClient.connect();
      db = mongoClient.db(DB_NAME);

      const uDocs = await db.collection("users").find({}).toArray();
      uDocs.forEach((doc) => {
        delete doc._id;
        usersData[doc.username] = doc;
      });

      const gDocs = await db.collection("groups").find({}).toArray();
      gDocs.forEach((doc) => {
        delete doc._id;
        groups[doc.id] = doc;
      });

      const mDocs = await db
        .collection("messages")
        .find({})
        .sort({ time: 1 })
        .toArray();
      mDocs.forEach((doc) => {
        const rk = doc.roomKey;
        delete doc._id;
        delete doc.roomKey;
        if (rk.startsWith("dm__")) {
          if (!dmHistory[rk]) dmHistory[rk] = [];
          dmHistory[rk].push(doc);
        } else if (rk.startsWith("group__")) {
          const gid = rk.replace("group__", "");
          if (!groupHistory[gid]) groupHistory[gid] = [];
          groupHistory[gid].push(doc);
        }
      });

      const pDocs = await db.collection("pins").find({}).toArray();
      pDocs.forEach((doc) => {
        pinnedMessages[doc.roomKey] = doc.pinnedMessage || null;
      });

      console.log("✅ Đã kết nối MongoDB thành công.");
      return;
    } catch (err) {
      console.error(
        "⚠️ Không kết nối được MongoDB, chuyển sang lưu trữ cục bộ:",
        err.message,
      );
      db = null;
    }
  }

  if (fs.existsSync(LOCAL_STORE_FILE)) {
    try {
      const raw = await fs.promises.readFile(LOCAL_STORE_FILE, "utf8");
      const parsed = JSON.parse(raw);
      usersData = parsed.usersData || {};
      groups = parsed.groups || {};
      dmHistory = parsed.dmHistory || {};
      groupHistory = parsed.groupHistory || {};
      pinnedMessages = parsed.pinnedMessages || {};
      console.log("✅ Đã tải dữ liệu từ tệp cục bộ data/store.json.");
    } catch (err) {
      console.error("⚠️ Lỗi đọc store.json:", err.message);
    }
  }
}

/* ══ AUTH API ══ */
app.post("/auth/send-otp", async (req, res) => {
  try {
    const username = String(req.body.username || "").trim();
    const displayName = String(req.body.displayName || "").trim();
    const phone = String(req.body.phone || "").trim();
    const email = String(req.body.email || "")
      .trim()
      .toLowerCase();

    if (!username || !displayName || !phone || !email) {
      return res.status(400).json({ error: "Vui lòng nhập đầy đủ thông tin." });
    }
    if (usersData[username])
      return res.status(400).json({ error: "Tên đăng nhập này đã tồn tại." });
    if (Object.values(usersData).some((u) => u.phone === phone)) {
      return res
        .status(400)
        .json({ error: "Số điện thoại này đã được đăng ký." });
    }
    if (Object.values(usersData).some((u) => u.email === email)) {
      return res
        .status(400)
        .json({ error: "Email này đã được sử dụng cho tài khoản khác." });
    }

    const code = String(Math.floor(100000 + Math.random() * 900000));
    pendingRegOtps.set(email, { code, expiresAt: Date.now() + 5 * 60 * 1000 });

    await sendOtpEmail(email, code, "đăng ký tài khoản CHAT");
    return res.json({
      ok: true,
      message: `Đã gửi mã OTP 6 số tới ${email}. Vui lòng kiểm tra hộp thư.`,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Lỗi gửi mã OTP." });
  }
});

app.post("/auth/register", async (req, res) => {
  try {
    const username = String(req.body.username || "").trim();
    const displayName = String(req.body.displayName || "").trim();
    const dob = String(req.body.dob || "").trim();
    const phone = String(req.body.phone || "").trim();
    const email = String(req.body.email || "")
      .trim()
      .toLowerCase();
    const otp = String(req.body.otp || "").trim();
    const password = String(req.body.password || "");
    const confirmPassword = String(req.body.confirmPassword || "");

    if (
      !username ||
      !displayName ||
      !dob ||
      !phone ||
      !email ||
      !otp ||
      !password
    ) {
      return res
        .status(400)
        .json({ error: "Vui lòng điền đầy đủ tất cả các trường." });
    }
    if (password !== confirmPassword)
      return res
        .status(400)
        .json({ error: "Mật khẩu nhập lại không trùng khớp." });
    if (!isValidPassword(password)) {
      return res.status(400).json({
        error:
          "Mật khẩu phải từ 6 ký tự trở lên, gồm cả chữ hoa và chữ thường.",
      });
    }
    if (usersData[username])
      return res.status(400).json({ error: "Tên đăng nhập đã tồn tại." });

    const otpEntry = pendingRegOtps.get(email);
    if (!otpEntry || otpEntry.code !== otp || Date.now() > otpEntry.expiresAt) {
      return res
        .status(400)
        .json({ error: "Mã OTP không chính xác hoặc đã hết hạn." });
    }

    pendingRegOtps.delete(email);

    usersData[username] = {
      username,
      passwordHash: hashPassword(password),
      email,
      phone,
      profile: {
        username,
        displayName,
        phone,
        email,
        avatar: "",
        dob,
        job: "",
        location: "",
        bio: "",
      },
      friends: [],
      friendMeta: {},
      friendRequests: [],
      blockedUsers: [],
      mutedRooms: [],
      nicknames: {},
      privacy: { showOnline: true, showReadReceipts: true },
    };

    await persistUser(username);
    io.emit("profile_updated", publicProfile(username));
    return res.json({ ok: true, username });
  } catch (err) {
    return res
      .status(500)
      .json({ error: err.message || "Lỗi đăng ký tài khoản." });
  }
});

app.post("/auth/login", (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  const user = usersData[username];
  if (!user || user.passwordHash !== hashPassword(password)) {
    return res.status(401).json({ error: "Sai tên đăng nhập hoặc mật khẩu." });
  }
  const token = crypto.randomBytes(24).toString("hex");
  activeTokens.set(token, username);
  return res.json({ ok: true, username, token });
});

app.post("/auth/forgot-send-otp", async (req, res) => {
  try {
    const email = String(req.body.email || "")
      .trim()
      .toLowerCase();
    const user = Object.values(usersData).find((u) => u.email === email);
    if (!user)
      return res
        .status(404)
        .json({ error: "Không tìm thấy tài khoản nào đăng ký với email này." });

    const code = String(Math.floor(100000 + Math.random() * 900000));
    pendingForgotOtps.set(email, {
      code,
      expiresAt: Date.now() + 5 * 60 * 1000,
      username: user.username,
    });
    await sendOtpEmail(email, code, "khôi phục mật khẩu CHAT");
    return res.json({
      ok: true,
      message: `Đã gửi mã OTP khôi phục tới ${email}.`,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Lỗi gửi OTP." });
  }
});

app.post("/auth/reset-password", async (req, res) => {
  try {
    const email = String(req.body.email || "")
      .trim()
      .toLowerCase();
    const otp = String(req.body.otp || "").trim();
    const newPassword = String(req.body.newPassword || "");
    const confirmNewPassword = String(req.body.confirmNewPassword || "");

    const entry = pendingForgotOtps.get(email);
    if (!entry || entry.code !== otp || Date.now() > entry.expiresAt) {
      return res
        .status(400)
        .json({ error: "Mã OTP không đúng hoặc đã hết hạn." });
    }
    const user = usersData[entry.username];
    if (!user)
      return res.status(404).json({ error: "Tài khoản không tồn tại." });

    if (newPassword || confirmNewPassword) {
      if (newPassword !== confirmNewPassword)
        return res
          .status(400)
          .json({ error: "Mật khẩu mới nhập lại không trùng khớp." });
      if (!isValidPassword(newPassword)) {
        return res.status(400).json({
          error: "Mật khẩu mới phải tối thiểu 6 ký tự, có chữ hoa và thường.",
        });
      }
      user.passwordHash = hashPassword(newPassword);
      await persistUser(user.username);
    }

    pendingForgotOtps.delete(email);
    const token = crypto.randomBytes(24).toString("hex");
    activeTokens.set(token, user.username);
    return res.json({ ok: true, username: user.username, token });
  } catch (err) {
    return res
      .status(500)
      .json({ error: err.message || "Lỗi đặt lại mật khẩu." });
  }
});

app.post("/auth/change-password", async (req, res) => {
  try {
    const token = String(req.body.token || "");
    const currentPassword = String(req.body.currentPassword || "");
    const newPassword = String(req.body.newPassword || "");
    const confirmNewPassword = String(req.body.confirmNewPassword || "");

    const username = activeTokens.get(token);
    if (!username || !usersData[username])
      return res.status(401).json({ error: "Phiên đăng nhập không hợp lệ." });

    const user = usersData[username];
    if (user.passwordHash !== hashPassword(currentPassword)) {
      return res
        .status(400)
        .json({ error: "Mật khẩu hiện tại không chính xác." });
    }
    if (newPassword !== confirmNewPassword)
      return res
        .status(400)
        .json({ error: "Mật khẩu mới nhập lại không trùng khớp." });
    if (!isValidPassword(newPassword)) {
      return res.status(400).json({
        error: "Mật khẩu mới phải tối thiểu 6 ký tự, có chữ hoa và chữ thường.",
      });
    }

    user.passwordHash = hashPassword(newPassword);
    await persistUser(username);
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Lỗi đổi mật khẩu." });
  }
});

/* Tự xóa tài khoản của bản thân */
app.post("/auth/delete-account", async (req, res) => {
  try {
    const token = String(req.body.token || "");
    const password = String(req.body.password || "");
    const username = activeTokens.get(token);
    if (!username || !usersData[username])
      return res.status(401).json({ error: "Phiên đăng nhập không hợp lệ." });

    const user = usersData[username];
    if (user.passwordHash !== hashPassword(password)) {
      return res
        .status(400)
        .json({ error: "Mật khẩu xác nhận không chính xác." });
    }

    for (const otherName of Object.keys(usersData)) {
      if (otherName === username) continue;
      const other = usersData[otherName];
      other.friends = (other.friends || []).filter((f) => f !== username);
      other.friendRequests = (other.friendRequests || []).filter(
        (r) => r !== username,
      );
      other.blockedUsers = (other.blockedUsers || []).filter(
        (b) => b !== username,
      );
      if (other.friendMeta) delete other.friendMeta[username];
      await persistUser(otherName);
    }

    for (const gid of Object.keys(groups)) {
      const g = groups[gid];
      g.members = (g.members || []).filter((m) => m !== username);
      g.pendingMembers = (g.pendingMembers || []).filter((m) => m !== username);
      if (g.members.length === 0) {
        delete groups[gid];
        await deleteGroupFromStorage(gid);
      } else {
        if (g.createdBy === username) g.createdBy = g.members[0];
        await persistGroup(gid);
      }
    }

    delete usersData[username];
    await deleteUserFromStorage(username);

    for (const [tk, uname] of activeTokens.entries()) {
      if (uname === username) activeTokens.delete(tk);
    }
    const sockId = onlineSockets.get(username);
    if (sockId) {
      io.to(sockId).emit("account_deleted");
      onlineSockets.delete(username);
    }
    io.emit("user_removed", username);
    broadcastOnlineUsers();

    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Lỗi xóa tài khoản." });
  }
});

app.get("/users/search-phone", (req, res) => {
  const phone = String(req.query.phone || "").trim();
  if (!phone) return res.json({ found: null });
  const user = Object.values(usersData).find((u) => u.phone === phone);
  if (!user) return res.json({ found: null });
  return res.json({ found: publicProfile(user.username) });
});

/* ══ SOCKET.IO ══ */
io.on("connection", (socket) => {
  const currentUser = () => socketToUser.get(socket.id);

  socket.on("join", ({ username, token }) => {
    const validUser = activeTokens.get(token);
    if (!validUser || validUser !== username || !usersData[username]) {
      socket.emit(
        "join_error",
        "Phiên đăng nhập đã hết hạn, vui lòng đăng nhập lại.",
      );
      return;
    }

    socketToUser.set(socket.id, username);
    onlineSockets.set(username, socket.id);

    const user = usersData[username];
    const userGroups = getUserGroups(username);
    userGroups.forEach((g) => socket.join(groupKey(g.id)));

    socket.emit("join_success", {
      username,
      friends: user.friends || [],
      friendMeta: user.friendMeta || {},
      nicknames: user.nicknames || {},
      blockedUsers: user.blockedUsers || [],
      mutedRooms: user.mutedRooms || [],
      privacy: user.privacy || { showOnline: true, showReadReceipts: true },
      friendRequests: user.friendRequests || [],
      onlineUsers: getVisibleOnlineUsers(),
      groups: userGroups,
      profiles: allProfilesMap(),
    });

    broadcastOnlineUsers();
  });

  socket.on(
    "update_profile",
    async ({ displayName, avatar, dob, job, location, bio }) => {
      const me = currentUser();
      if (!me || !usersData[me]) return;
      const u = usersData[me];
      u.profile = {
        ...u.profile,
        displayName: displayName
          ? String(displayName).trim()
          : u.profile.displayName,
        avatar: typeof avatar === "string" ? avatar : u.profile.avatar,
        dob: typeof dob === "string" ? dob : u.profile.dob,
        job: typeof job === "string" ? job : u.profile.job,
        location: typeof location === "string" ? location : u.profile.location,
        bio: typeof bio === "string" ? bio : u.profile.bio,
      };
      await persistUser(me);
      io.emit("profile_updated", publicProfile(me));
    },
  );

  socket.on("update_privacy", async (privacy) => {
    const me = currentUser();
    if (!me || !usersData[me]) return;
    usersData[me].privacy = {
      showOnline: privacy?.showOnline !== false,
      showReadReceipts: privacy?.showReadReceipts !== false,
    };
    await persistUser(me);
    socket.emit("privacy_updated", usersData[me].privacy);
    broadcastOnlineUsers();
  });

  socket.on("set_nickname", async ({ targetUsername, nickname }) => {
    const me = currentUser();
    if (!me || !usersData[me] || !targetUsername) return;
    if (!usersData[me].nicknames) usersData[me].nicknames = {};
    const clean = String(nickname || "").trim();
    if (clean) usersData[me].nicknames[targetUsername] = clean;
    else delete usersData[me].nicknames[targetUsername];
    await persistUser(me);
    socket.emit("nicknames_updated", usersData[me].nicknames);
  });

  socket.on("toggle_mute_room", async ({ roomKey }) => {
    const me = currentUser();
    if (!me || !usersData[me] || !roomKey) return;
    const list = usersData[me].mutedRooms || [];
    if (list.includes(roomKey)) {
      usersData[me].mutedRooms = list.filter((r) => r !== roomKey);
    } else {
      usersData[me].mutedRooms = [...list, roomKey];
    }
    await persistUser(me);
    socket.emit("muted_rooms_updated", usersData[me].mutedRooms);
  });

  socket.on("toggle_block_user", async ({ targetUsername }) => {
    const me = currentUser();
    if (!me || !usersData[me] || !targetUsername || me === targetUsername)
      return;
    const list = usersData[me].blockedUsers || [];
    if (list.includes(targetUsername)) {
      usersData[me].blockedUsers = list.filter((u) => u !== targetUsername);
    } else {
      usersData[me].blockedUsers = [...list, targetUsername];
    }
    await persistUser(me);
    socket.emit("blocked_users_updated", usersData[me].blockedUsers);
  });

  socket.on("send_friend_request", async (targetUsername) => {
    const me = currentUser();
    if (
      !me ||
      !targetUsername ||
      me === targetUsername ||
      !usersData[targetUsername]
    )
      return;
    const target = usersData[targetUsername];
    if ((target.blockedUsers || []).includes(me)) return;
    if (target.friends.includes(me)) return;
    if (!target.friendRequests.includes(me)) {
      target.friendRequests.push(me);
      await persistUser(targetUsername);
    }
    const targetSock = onlineSockets.get(targetUsername);
    if (targetSock) {
      io.to(targetSock).emit("receive_friend_request", {
        username: me,
        profile: publicProfile(me),
      });
    }
  });

  socket.on("accept_friend_request", async (requesterUsername) => {
    const me = currentUser();
    if (
      !me ||
      !requesterUsername ||
      !usersData[me] ||
      !usersData[requesterUsername]
    )
      return;
    const myUser = usersData[me];
    const reqUser = usersData[requesterUsername];

    myUser.friendRequests = (myUser.friendRequests || []).filter(
      (u) => u !== requesterUsername,
    );
    const since = new Date().toISOString();

    if (!myUser.friends.includes(requesterUsername)) {
      myUser.friends.push(requesterUsername);
      myUser.friendMeta[requesterUsername] = { since };
    }
    if (!reqUser.friends.includes(me)) {
      reqUser.friends.push(me);
      reqUser.friendMeta[me] = { since };
    }

    await persistUser(me);
    await persistUser(requesterUsername);

    socket.emit("friend_added", {
      username: requesterUsername,
      since,
      profile: publicProfile(requesterUsername),
    });
    const reqSock = onlineSockets.get(requesterUsername);
    if (reqSock) {
      io.to(reqSock).emit("friend_added", {
        username: me,
        since,
        profile: publicProfile(me),
      });
    }
  });

  socket.on("send_realtime_notice", ({ target, title, content, image }) => {
    const me = currentUser();
    if (!me || (!content && !image)) return;
    const senderName = getDisplayNameOf(me);
    const payload = {
      senderUsername: me,
      senderName,
      title: String(title || "").trim(),
      content: String(content || "").trim(),
      image: image || "",
      time: new Date().toISOString(),
    };
    if (target === "ALL") {
      io.emit("realtime_notice", payload);
    } else {
      const targetSock = onlineSockets.get(target);
      if (targetSock) io.to(targetSock).emit("realtime_notice", payload);
      socket.emit("realtime_notice", payload);
    }
  });

  socket.on("get_dm_history", ({ with: peer }) => {
    const me = currentUser();
    if (!me || !peer) return;
    const key = dmKey(me, peer);
    socket.emit("chat_history", {
      messages: dmHistory[key] || [],
      pinnedMessage: pinnedMessages[key] || null,
      peerProfile: publicProfile(peer),
    });
  });

  socket.on("private_message", async ({ receiver, message, file, replyTo }) => {
    const me = currentUser();
    if (!me || !receiver || !usersData[receiver]) return;
    if ((usersData[me]?.blockedUsers || []).includes(receiver)) {
      socket.emit(
        "sys_error",
        "Bạn đã chặn người dùng này. Hãy bỏ chặn để nhắn tin.",
      );
      return;
    }
    if ((usersData[receiver]?.blockedUsers || []).includes(me)) {
      socket.emit(
        "sys_error",
        "Không thể gửi tin nhắn vì người nhận đã chặn bạn.",
      );
      return;
    }

    const key = dmKey(me, receiver);
    const targetSock = onlineSockets.get(receiver);
    const now = new Date().toISOString();

    const msgObj = {
      id: genId("msg"),
      type: "dm",
      sender: me,
      receiver,
      message: String(message || ""),
      file: file || null,
      replyTo: replyTo || null,
      time: now,
      status: {
        sentAt: now,
        deliveredAt: targetSock ? now : null,
        seenAt: null,
      },
    };

    if (!dmHistory[key]) dmHistory[key] = [];
    dmHistory[key].push(msgObj);
    await persistMessage(key, msgObj);

    socket.emit("receive_message", msgObj);
    if (targetSock) io.to(targetSock).emit("receive_message", msgObj);

    // Tính năng AI 1: Hỏi trực tiếp @AI trong chat 1-1
    if (/^@ai\b/i.test(msgObj.message.trim())) {
      const promptText = msgObj.message.replace(/^@ai\b/i, "").trim();
      if (promptText) {
        try {
          const aiReply = await askGeminiAI(
            "Bạn là Trợ lý AI tích hợp trong ứng dụng nhắn tin CHAT. Trả lời bằng tiếng Việt ngắn gọn, thân thiện, hữu ích và chính xác.",
            `${getDisplayNameOf(me)} hỏi: ${promptText}`,
          );
          const aiMsgObj = {
            id: genId("aimsg"),
            type: "dm",
            sender: "AI_BOT",
            receiver: receiver,
            message: `🤖 Trợ lý AI:\n${aiReply}`,
            file: null,
            replyTo: {
              id: msgObj.id,
              sender: getDisplayNameOf(me),
              text: msgObj.message,
            },
            time: new Date().toISOString(),
            status: {
              sentAt: new Date().toISOString(),
              deliveredAt: new Date().toISOString(),
              seenAt: null,
            },
          };
          dmHistory[key].push(aiMsgObj);
          await persistMessage(key, aiMsgObj);
          socket.emit("receive_message", aiMsgObj);
          if (targetSock) io.to(targetSock).emit("receive_message", aiMsgObj);
        } catch (err) {
          socket.emit("sys_error", `Lỗi Trợ lý AI: ${err.message}`);
        }
      }
    }
  });

  socket.on("mark_dm_seen", async ({ peer }) => {
    const me = currentUser();
    if (!me || !peer) return;
    if (usersData[me]?.privacy?.showReadReceipts === false) return;

    const key = dmKey(me, peer);
    const msgs = dmHistory[key] || [];
    const now = new Date().toISOString();
    const peerSock = onlineSockets.get(peer);

    for (const m of msgs) {
      if (
        m.sender === peer &&
        m.receiver === me &&
        m.status &&
        !m.status.seenAt
      ) {
        m.status.seenAt = now;
        await persistMessage(key, m);
        if (peerSock)
          io.to(peerSock).emit("message_status_update", {
            messageId: m.id,
            status: m.status,
          });
      }
    }
  });

  socket.on("recall_dm_message", async ({ peer, messageId }) => {
    const me = currentUser();
    if (!me || !peer || !messageId) return;
    const key = dmKey(me, peer);
    const msg = (dmHistory[key] || []).find(
      (m) => m.id === messageId && m.sender === me,
    );
    if (!msg) return;
    msg.recalled = true;
    msg.message = "";
    msg.file = null;
    await persistMessage(key, msg);

    socket.emit("message_recalled", { messageId });
    const peerSock = onlineSockets.get(peer);
    if (peerSock) io.to(peerSock).emit("message_recalled", { messageId });
  });

  /* ══ NHÓM CHAT NÂNG CAO ══ */
  function broadcastGroupUpdate(grp) {
    grp.members.forEach((m) => {
      const mSock = onlineSockets.get(m);
      if (mSock) {
        io.to(mSock).emit("group_updated", {
          group: grp,
          groups: getUserGroups(m),
          profiles: allProfilesMap(),
        });
      }
    });
  }

  socket.on("create_group", async ({ name, members }) => {
    const me = currentUser();
    if (!me || !name) return;
    const uniqueMembers = Array.from(
      new Set([me, ...(Array.isArray(members) ? members : [])]),
    );
    const gid = genId("grp");
    const grp = {
      id: gid,
      name: String(name).trim(),
      avatar: "",
      inviteCode: genInviteCode(),
      requireApproval: false,
      pendingMembers: [],
      members: uniqueMembers,
      createdBy: me,
      createdAt: new Date().toISOString(),
    };
    groups[gid] = grp;
    await persistGroup(gid);

    const sysMsg = {
      id: genId("sys"),
      type: "system",
      groupId: gid,
      message: `${getDisplayNameOf(me)} đã tạo nhóm "${grp.name}"`,
      time: new Date().toISOString(),
    };
    groupHistory[gid] = [sysMsg];
    await persistMessage(groupKey(gid), sysMsg);

    uniqueMembers.forEach((m) => {
      const mSockId = onlineSockets.get(m);
      if (mSockId) {
        const sObj = io.sockets.sockets.get(mSockId);
        if (sObj) sObj.join(groupKey(gid));
        io.to(mSockId).emit("group_created", {
          group: grp,
          groups: getUserGroups(m),
          profiles: allProfilesMap(),
        });
      }
    });
  });

  socket.on("rename_group", async ({ groupId, newName }) => {
    const me = currentUser();
    const grp = groups[groupId];
    if (!me || !grp || !grp.members.includes(me) || !newName) return;
    grp.name = String(newName).trim();
    await persistGroup(groupId);
    broadcastGroupUpdate(grp);
  });

  socket.on("update_group_avatar", async ({ groupId, avatar }) => {
    const me = currentUser();
    const grp = groups[groupId];
    if (!me || !grp || !grp.members.includes(me)) return;
    grp.avatar = String(avatar || "");
    await persistGroup(groupId);
    broadcastGroupUpdate(grp);

    const sysMsg = {
      id: genId("sys"),
      type: "system",
      groupId,
      message: `${getDisplayNameOf(me)} đã cập nhật ảnh đại diện nhóm`,
      time: new Date().toISOString(),
    };
    groupHistory[groupId].push(sysMsg);
    await persistMessage(groupKey(groupId), sysMsg);
    io.to(groupKey(groupId)).emit("receive_group_message", sysMsg);
  });

  socket.on("toggle_group_approval", async ({ groupId, requireApproval }) => {
    const me = currentUser();
    const grp = groups[groupId];
    if (!me || !grp || grp.createdBy !== me) return;
    grp.requireApproval = !!requireApproval;
    await persistGroup(groupId);
    broadcastGroupUpdate(grp);
  });

  socket.on("join_group_by_code", async ({ code }) => {
    const me = currentUser();
    if (!me || !code) return;
    const cleanCode = String(code)
      .trim()
      .toUpperCase()
      .replace(/.*JOIN=/i, "");
    const grp = Object.values(groups).find((g) => g.inviteCode === cleanCode);
    if (!grp) {
      socket.emit("sys_error", "Mã nhóm hoặc liên kết nhóm không hợp lệ.");
      return;
    }
    if (grp.members.includes(me)) {
      socket.emit("sys_error", "Bạn đã là thành viên của nhóm này.");
      return;
    }

    if (grp.requireApproval) {
      if (!grp.pendingMembers) grp.pendingMembers = [];
      if (!grp.pendingMembers.includes(me)) {
        grp.pendingMembers.push(me);
        await persistGroup(grp.id);
        broadcastGroupUpdate(grp);
      }
      socket.emit(
        "sys_error",
        `Đã gửi yêu cầu tham gia nhóm "${grp.name}". Vui lòng chờ trưởng nhóm phê duyệt.`,
      );
    } else {
      grp.members.push(me);
      await persistGroup(grp.id);
      socket.join(groupKey(grp.id));

      const sysMsg = {
        id: genId("sys"),
        type: "system",
        groupId: grp.id,
        message: `${getDisplayNameOf(me)} đã tham gia nhóm qua liên kết mời`,
        time: new Date().toISOString(),
      };
      if (!groupHistory[grp.id]) groupHistory[grp.id] = [];
      groupHistory[grp.id].push(sysMsg);
      await persistMessage(groupKey(grp.id), sysMsg);

      broadcastGroupUpdate(grp);
      io.to(groupKey(grp.id)).emit("receive_group_message", sysMsg);
    }
  });

  socket.on(
    "approve_group_member",
    async ({ groupId, targetUsername, approve }) => {
      const me = currentUser();
      const grp = groups[groupId];
      if (!me || !grp || grp.createdBy !== me || !targetUsername) return;
      grp.pendingMembers = (grp.pendingMembers || []).filter(
        (u) => u !== targetUsername,
      );

      if (
        approve &&
        usersData[targetUsername] &&
        !grp.members.includes(targetUsername)
      ) {
        grp.members.push(targetUsername);
        const targetSockId = onlineSockets.get(targetUsername);
        if (targetSockId) {
          const sObj = io.sockets.sockets.get(targetSockId);
          if (sObj) sObj.join(groupKey(groupId));
        }
        const sysMsg = {
          id: genId("sys"),
          type: "system",
          groupId,
          message: `Trưởng nhóm đã duyệt ${getDisplayNameOf(targetUsername)} vào nhóm`,
          time: new Date().toISOString(),
        };
        if (!groupHistory[groupId]) groupHistory[groupId] = [];
        groupHistory[groupId].push(sysMsg);
        await persistMessage(groupKey(groupId), sysMsg);
        io.to(groupKey(groupId)).emit("receive_group_message", sysMsg);
      }

      await persistGroup(groupId);
      broadcastGroupUpdate(grp);
    },
  );

  socket.on("kick_group_member", async ({ groupId, targetUsername }) => {
    const me = currentUser();
    const grp = groups[groupId];
    if (
      !me ||
      !grp ||
      grp.createdBy !== me ||
      !targetUsername ||
      targetUsername === me
    )
      return;
    if (!grp.members.includes(targetUsername)) return;

    grp.members = grp.members.filter((m) => m !== targetUsername);
    await persistGroup(groupId);

    const targetSockId = onlineSockets.get(targetUsername);
    if (targetSockId) {
      const sObj = io.sockets.sockets.get(targetSockId);
      if (sObj) sObj.leave(groupKey(groupId));
      io.to(targetSockId).emit("kicked_from_group", {
        groupId,
        groupName: grp.name,
        groups: getUserGroups(targetUsername),
      });
    }

    const sysMsg = {
      id: genId("sys"),
      type: "system",
      groupId,
      message: `${getDisplayNameOf(targetUsername)} đã bị mời ra khỏi nhóm`,
      time: new Date().toISOString(),
    };
    if (!groupHistory[groupId]) groupHistory[groupId] = [];
    groupHistory[groupId].push(sysMsg);
    await persistMessage(groupKey(groupId), sysMsg);

    broadcastGroupUpdate(grp);
    io.to(groupKey(groupId)).emit("receive_group_message", sysMsg);
  });

  socket.on("invite_to_group", async ({ groupId, username }) => {
    const me = currentUser();
    const grp = groups[groupId];
    if (!me || !grp || !grp.members.includes(me) || !usersData[username])
      return;
    if (grp.members.includes(username)) return;

    if (grp.requireApproval && grp.createdBy !== me) {
      if (!grp.pendingMembers) grp.pendingMembers = [];
      if (!grp.pendingMembers.includes(username)) {
        grp.pendingMembers.push(username);
        await persistGroup(groupId);
        broadcastGroupUpdate(grp);
      }
      socket.emit(
        "sys_error",
        `Đã gửi yêu cầu thêm ${getDisplayNameOf(username)} chờ trưởng nhóm duyệt.`,
      );
      return;
    }

    grp.members.push(username);
    await persistGroup(groupId);

    const sysMsg = {
      id: genId("sys"),
      type: "system",
      groupId,
      message: `${getDisplayNameOf(me)} đã mời ${getDisplayNameOf(username)} vào nhóm`,
      time: new Date().toISOString(),
    };
    if (!groupHistory[groupId]) groupHistory[groupId] = [];
    groupHistory[groupId].push(sysMsg);
    await persistMessage(groupKey(groupId), sysMsg);

    const targetSockId = onlineSockets.get(username);
    if (targetSockId) {
      const sObj = io.sockets.sockets.get(targetSockId);
      if (sObj) sObj.join(groupKey(groupId));
    }

    broadcastGroupUpdate(grp);
    io.to(groupKey(groupId)).emit("receive_group_message", sysMsg);
  });

  socket.on("get_group_history", ({ groupId }) => {
    const me = currentUser();
    const grp = groups[groupId];
    if (!me || !grp || !grp.members.includes(me)) return;
    socket.emit("group_history", {
      messages: groupHistory[groupId] || [],
      pinnedMessage: pinnedMessages[groupKey(groupId)] || null,
      profiles: allProfilesMap(),
    });
  });

  socket.on("group_message", async ({ groupId, message, file, replyTo }) => {
    const me = currentUser();
    const grp = groups[groupId];
    if (!me || !grp || !grp.members.includes(me)) return;

    const msgObj = {
      id: genId("gmsg"),
      type: "group",
      groupId,
      sender: me,
      message: String(message || ""),
      file: file || null,
      replyTo: replyTo || null,
      time: new Date().toISOString(),
      status: { seenBy: [me] },
    };

    if (!groupHistory[groupId]) groupHistory[groupId] = [];
    groupHistory[groupId].push(msgObj);
    await persistMessage(groupKey(groupId), msgObj);

    io.to(groupKey(groupId)).emit("receive_group_message", msgObj);

    // Tính năng AI 1: Hỏi trực tiếp @AI trong chat nhóm
    if (/^@ai\b/i.test(msgObj.message.trim())) {
      const promptText = msgObj.message.replace(/^@ai\b/i, "").trim();
      if (promptText) {
        try {
          const aiReply = await askGeminiAI(
            "Bạn là Trợ lý AI tích hợp trong nhóm chat CHAT. Trả lời bằng tiếng Việt ngắn gọn, thân thiện, hữu ích và chính xác.",
            `${getDisplayNameOf(me)} hỏi trong nhóm "${grp.name}": ${promptText}`,
          );
          const aiMsgObj = {
            id: genId("aigmsg"),
            type: "group",
            groupId,
            sender: "AI_BOT",
            message: `🤖 Trợ lý AI:\n${aiReply}`,
            file: null,
            replyTo: {
              id: msgObj.id,
              sender: getDisplayNameOf(me),
              text: msgObj.message,
            },
            time: new Date().toISOString(),
            status: { seenBy: [me] },
          };
          groupHistory[groupId].push(aiMsgObj);
          await persistMessage(groupKey(groupId), aiMsgObj);
          io.to(groupKey(groupId)).emit("receive_group_message", aiMsgObj);
        } catch (err) {
          socket.emit("sys_error", `Lỗi Trợ lý AI: ${err.message}`);
        }
      }
    }
  });

  socket.on("recall_group_message", async ({ groupId, messageId }) => {
    const me = currentUser();
    const grp = groups[groupId];
    if (!me || !grp || !grp.members.includes(me)) return;
    const msg = (groupHistory[groupId] || []).find(
      (m) => m.id === messageId && m.sender === me,
    );
    if (!msg) return;
    msg.recalled = true;
    msg.message = "";
    msg.file = null;
    await persistMessage(groupKey(groupId), msg);

    io.to(groupKey(groupId)).emit("group_message_recalled", {
      groupId,
      messageId,
    });
  });

  socket.on("toggle_pin_message", async ({ roomType, targetId, messageId }) => {
    const me = currentUser();
    if (!me || !roomType || !targetId) return;
    const rk = roomType === "dm" ? dmKey(me, targetId) : groupKey(targetId);

    if (!messageId) {
      pinnedMessages[rk] = null;
    } else {
      const list =
        roomType === "dm" ? dmHistory[rk] || [] : groupHistory[targetId] || [];
      const targetMsg = list.find((m) => m.id === messageId);
      if (!targetMsg) return;
      pinnedMessages[rk] = {
        id: targetMsg.id,
        sender: getDisplayNameOf(targetMsg.sender),
        text: targetMsg.file
          ? `[${targetMsg.file.originalName}]`
          : targetMsg.message,
        pinnedBy: getDisplayNameOf(me),
      };
    }

    await persistPin(rk);

    if (roomType === "dm") {
      socket.emit("pin_updated", {
        roomKey: rk,
        pinnedMessage: pinnedMessages[rk],
      });
      const peerSock = onlineSockets.get(targetId);
      if (peerSock)
        io.to(peerSock).emit("pin_updated", {
          roomKey: rk,
          pinnedMessage: pinnedMessages[rk],
        });
    } else {
      io.to(rk).emit("pin_updated", {
        roomKey: rk,
        pinnedMessage: pinnedMessages[rk],
      });
    }
  });

  socket.on("typing_dm", ({ receiver, isTyping }) => {
    const me = currentUser();
    if (!me || !receiver) return;
    const peerSock = onlineSockets.get(receiver);
    if (peerSock)
      io.to(peerSock).emit("typing_dm", { sender: me, isTyping: !!isTyping });
  });

  socket.on("typing_group", ({ groupId, isTyping }) => {
    const me = currentUser();
    if (!me || !groupId) return;
    socket
      .to(groupKey(groupId))
      .emit("typing_group", { groupId, sender: me, isTyping: !!isTyping });
  });

  /* ══ WEBRTC CALL SIGNALING ══ */
  socket.on("call_offer", ({ to, offer, groupId, groupName, callType }) => {
    const me = currentUser();
    if (!me || !to) return;
    if (
      (usersData[me]?.blockedUsers || []).includes(to) ||
      (usersData[to]?.blockedUsers || []).includes(me)
    ) {
      socket.emit("call_unavailable", { to, callType });
      return;
    }
    const type = callType === "audio" ? "audio" : "video";
    const targetSocket = onlineSockets.get(to);
    if (!targetSocket) {
      socket.emit("call_unavailable", { to, callType: type });
      return;
    }
    const senderProfile = publicProfile(me);
    io.to(targetSocket).emit("call_offer", {
      from: me,
      fromDisplayName: senderProfile.displayName,
      fromAvatar: senderProfile.avatar,
      offer,
      groupId: groupId || "",
      groupName: groupName || "",
      callType: type,
    });
  });

  socket.on("call_answer", ({ to, answer }) => {
    const me = currentUser();
    if (!me || !to) return;
    const targetSocket = onlineSockets.get(to);
    if (targetSocket)
      io.to(targetSocket).emit("call_answer", { from: me, answer });
  });

  socket.on("call_ice", ({ to, candidate }) => {
    const me = currentUser();
    if (!me || !to) return;
    const targetSocket = onlineSockets.get(to);
    if (targetSocket)
      io.to(targetSocket).emit("call_ice", { from: me, candidate });
  });

  socket.on("call_end", async ({ to, groupId, callType, durationText }) => {
    const me = currentUser();
    if (!me) return;
    const typeLabel =
      callType === "audio" ? "Cuộc gọi thoại" : "Cuộc gọi video";
    const timeStr = new Date().toLocaleTimeString("vi-VN", {
      hour: "2-digit",
      minute: "2-digit",
    });
    const logText = durationText
      ? `📞 ${typeLabel} (${durationText}) • ${timeStr}`
      : `📞 ${typeLabel} đã kết thúc • ${timeStr}`;

    if (to) {
      const targetSocket = onlineSockets.get(to);
      if (targetSocket) io.to(targetSocket).emit("call_end", { from: me });

      if (!groupId) {
        const key = dmKey(me, to);
        const logMsg = {
          id: genId("call"),
          type: "call_log",
          sender: me,
          receiver: to,
          message: logText,
          time: new Date().toISOString(),
        };
        if (!dmHistory[key]) dmHistory[key] = [];
        dmHistory[key].push(logMsg);
        await persistMessage(key, logMsg);
        socket.emit("receive_message", logMsg);
        if (targetSocket) io.to(targetSocket).emit("receive_message", logMsg);
      }
    }

    if (groupId && groups[groupId]) {
      const logMsg = {
        id: genId("gcall"),
        type: "call_log",
        groupId,
        sender: me,
        message: logText,
        time: new Date().toISOString(),
      };
      if (!groupHistory[groupId]) groupHistory[groupId] = [];
      groupHistory[groupId].push(logMsg);
      await persistMessage(groupKey(groupId), logMsg);
      io.to(groupKey(groupId)).emit("receive_group_message", logMsg);
    }
  });

  socket.on("call_reject", async ({ to, callType }) => {
    const me = currentUser();
    if (!me || !to) return;
    const targetSocket = onlineSockets.get(to);
    if (targetSocket) io.to(targetSocket).emit("call_reject", { from: me });

    const typeLabel =
      callType === "audio" ? "Cuộc gọi thoại" : "Cuộc gọi video";
    const timeStr = new Date().toLocaleTimeString("vi-VN", {
      hour: "2-digit",
      minute: "2-digit",
    });
    const key = dmKey(me, to);
    const logMsg = {
      id: genId("call"),
      type: "call_log",
      sender: to,
      receiver: me,
      message: `📵 ${typeLabel} bị từ chối • ${timeStr}`,
      time: new Date().toISOString(),
    };
    if (!dmHistory[key]) dmHistory[key] = [];
    dmHistory[key].push(logMsg);
    await persistMessage(key, logMsg);
    socket.emit("receive_message", logMsg);
    if (targetSocket) io.to(targetSocket).emit("receive_message", logMsg);
  });

  socket.on("disconnect", () => {
    const uname = socketToUser.get(socket.id);
    if (uname) {
      socketToUser.delete(socket.id);
      if (onlineSockets.get(uname) === socket.id) onlineSockets.delete(uname);
      broadcastOnlineUsers();
    }
  });
});

loadDatabase().then(() => {
  server.listen(PORT, () => {
    console.log(
      `✅ CHAT (Connect Humans Anywhere Together) running → http://localhost:${PORT}`,
    );
    console.log(
      GEMINI_API_KEY
        ? `🤖 GEMINI_API_KEY: Đã nạp (${GEMINI_API_KEY.slice(0, 8)}...)`
        : `⚠️ GEMINI_API_KEY: CHƯA NẠP (Kiểm tra lại file ${path.join(__dirname, ".env")})`,
    );
  });
});
