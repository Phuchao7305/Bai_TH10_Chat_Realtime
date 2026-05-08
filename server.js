const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { MongoClient } = require("mongodb");
const { v4: uuidv4 } = require("uuid");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 50e6,
  cors: {
    origin: process.env.FRONTEND_ORIGIN || "*",
    methods: ["GET", "POST"],
  },
});

/* ══ Static & JSON ══ */
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));
app.use("/uploads", express.static(path.join(__dirname, "public/uploads")));
app.get("/health", (_req, res) => res.json({ ok: true, time: ts() }));

/* ══ Account storage (file) ══ */
const dataDir = path.join(__dirname, "data");
const usersFile = path.join(dataDir, "users.json");
const chatFile = path.join(dataDir, "chat.json");
const mongoUri = process.env.MONGODB_URI || "";

let mongoClient = null;
let mongoDb = null;

function ensureUsersFile() {
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  if (!fs.existsSync(usersFile)) {
    fs.writeFileSync(usersFile, JSON.stringify({ users: {} }, null, 2), "utf8");
  }
  if (!fs.existsSync(chatFile)) {
    fs.writeFileSync(
      chatFile,
      JSON.stringify({ groups: {}, messages: {} }, null, 2),
      "utf8",
    );
  }
}

function readAccounts() {
  ensureUsersFile();
  try {
    const raw = fs.readFileSync(usersFile, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed.users || typeof parsed.users !== "object") return {};
    return parsed.users;
  } catch {
    return {};
  }
}

function saveAccounts(accounts) {
  ensureUsersFile();
  fs.writeFileSync(usersFile, JSON.stringify({ users: accounts }, null, 2), "utf8");
  void mirrorStateToMongo("users", { users: accounts });
}

function hashPassword(pw) {
  return crypto.createHash("sha256").update(pw).digest("hex");
}

function loadChatState() {
  ensureUsersFile();
  try {
    const raw = fs.readFileSync(chatFile, "utf8");
    const parsed = JSON.parse(raw);
    return {
      groups: parsed.groups && typeof parsed.groups === "object" ? parsed.groups : {},
      messages:
        parsed.messages && typeof parsed.messages === "object"
          ? parsed.messages
          : {},
    };
  } catch {
    return { groups: {}, messages: {} };
  }
}

function saveChatState() {
  ensureUsersFile();
  fs.writeFileSync(
    chatFile,
    JSON.stringify({ groups, messages }, null, 2),
    "utf8",
  );
  void mirrorStateToMongo("chat", { groups, messages });
}

async function connectMongo() {
  if (!mongoUri) return false;
  try {
    mongoClient = new MongoClient(mongoUri);
    await mongoClient.connect();
    mongoDb = mongoClient.db(process.env.MONGO_DB_NAME || "zalo_app");
    return true;
  } catch (err) {
    console.error("⚠️ MongoDB unavailable, fallback to file storage:", err.message);
    mongoDb = null;
    return false;
  }
}

async function mirrorStateToMongo(key, payload) {
  if (!mongoDb) return;
  try {
    const col = mongoDb.collection("state");
    await col.updateOne(
      { _id: key },
      { $set: { ...payload, updatedAt: ts() } },
      { upsert: true },
    );
  } catch (err) {
    console.error(`⚠️ Failed syncing ${key} to MongoDB:`, err.message);
  }
}

async function hydrateFromMongoToFiles() {
  if (!mongoDb) return;
  try {
    const col = mongoDb.collection("state");
    const usersDoc = await col.findOne({ _id: "users" });
    const chatDoc = await col.findOne({ _id: "chat" });
    if (usersDoc?.users) {
      fs.writeFileSync(
        usersFile,
        JSON.stringify({ users: usersDoc.users }, null, 2),
        "utf8",
      );
    }
    if (chatDoc?.groups && chatDoc?.messages) {
      fs.writeFileSync(
        chatFile,
        JSON.stringify(
          { groups: chatDoc.groups, messages: chatDoc.messages },
          null,
          2,
        ),
        "utf8",
      );
    }
  } catch (err) {
    console.error("⚠️ Failed hydrating data from MongoDB:", err.message);
  }
}

/* ══ Multer - lưu file upload ══ */
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(__dirname, "public/uploads");
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, uuidv4() + ext);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB
  fileFilter: (req, file, cb) => {
    const allowed = /jpeg|jpg|png|gif|webp|mp4|webm|mov|avi/;
    const ok =
      allowed.test(path.extname(file.originalname).toLowerCase()) ||
      allowed.test(file.mimetype);
    if (ok) cb(null, true);
    else cb(new Error("Chỉ hỗ trợ ảnh và video!"));
  },
});

/* ══ Upload endpoint ══ */
app.post("/upload", upload.single("file"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Không có file" });
  const isVideo =
    /mp4|webm|mov|avi/.test(
      path.extname(req.file.originalname).toLowerCase(),
    ) || req.file.mimetype.startsWith("video/");
  res.json({
    url: `/uploads/${req.file.filename}`,
    originalName: req.file.originalname,
    type: isVideo ? "video" : "image",
    size: req.file.size,
  });
});

/* ══ In-memory state ══ */
// users: { socketId: { username, friends: [], friendRequests: [] } }
const users = {};
const userSockets = {};
const groups = {};
const messages = {};
const sessions = {};
const caroGames = {};

function loadChatIntoMemory() {
  const persistedChat = loadChatState();
  Object.keys(groups).forEach((k) => delete groups[k]);
  Object.keys(messages).forEach((k) => delete messages[k]);
  Object.assign(groups, persistedChat.groups);
  Object.assign(messages, persistedChat.messages);
}
loadChatIntoMemory();

/* ══ Helpers ══ */
function dmKey(a, b) {
  return "dm__" + [a, b].sort().join("__");
}
function groupKey(gid) {
  return "group__" + gid;
}
function getGlobalUsers() {
  return Object.values(users).map((u) => u.username);
}
function ts() {
  return new Date().toISOString();
}

function markDelivered(msg) {
  if (!msg.status) msg.status = {};
  msg.status.deliveredAt = ts();
}

function markSeen(msg) {
  if (!msg.status) msg.status = {};
  msg.status.seenAt = ts();
}

function isFriend(a, b) {
  const sid = userSockets[a];
  if (!sid || !users[sid]) return false;
  return users[sid].friends.includes(b);
}

function accountExists(username) {
  const accounts = readAccounts();
  return !!accounts[username];
}

/* ══ Auth endpoints ══ */
app.post("/auth/register", (req, res) => {
  const username = String(req.body?.username || "")
    .trim()
    .slice(0, 25);
  const password = String(req.body?.password || "");
  if (!username || password.length < 4) {
    return res
      .status(400)
      .json({ error: "Tên đăng nhập và mật khẩu (>= 4 ký tự) là bắt buộc." });
  }

  const accounts = readAccounts();
  if (accounts[username]) {
    return res.status(409).json({ error: "Tài khoản đã tồn tại." });
  }

  accounts[username] = {
    passwordHash: hashPassword(password),
    friends: [],
    createdAt: ts(),
  };
  saveAccounts(accounts);
  return res.json({ ok: true });
});

app.post("/auth/login", (req, res) => {
  const username = String(req.body?.username || "")
    .trim()
    .slice(0, 25);
  const password = String(req.body?.password || "");
  const accounts = readAccounts();
  const account = accounts[username];
  if (!account || account.passwordHash !== hashPassword(password)) {
    return res.status(401).json({ error: "Sai tài khoản hoặc mật khẩu." });
  }
  const token = uuidv4();
  sessions[token] = { username, createdAt: ts() };
  return res.json({ ok: true, username, token });
});

/* ══ Socket.IO ══ */
io.on("connection", (socket) => {
  /* --- JOIN --- */
  socket.on("join", ({ username, token }) => {
    const trimmed = String(username || "")
      .trim()
      .slice(0, 25);
    if (!trimmed) return socket.emit("join_error", "Tên không hợp lệ!");
    if (!token || sessions[token]?.username !== trimmed) {
      return socket.emit("join_error", "Phiên đăng nhập không hợp lệ.");
    }
    if (!accountExists(trimmed)) {
      return socket.emit("join_error", "Tài khoản không tồn tại.");
    }

    const isExists = Object.values(users).find((u) => u.username === trimmed);
    if (isExists) return socket.emit("join_error", "Tên đã được dùng!");

    const accounts = readAccounts();
    const friends = Array.isArray(accounts[trimmed]?.friends)
      ? accounts[trimmed].friends
      : [];
    users[socket.id] = {
      username: trimmed,
      friends: [...friends],
      friendRequests: [],
    };
    userSockets[trimmed] = socket.id;
    socket.username = trimmed;

    const myGroups = Object.values(groups).filter((g) =>
      g.members.includes(trimmed),
    );

    socket.emit("join_success", {
      username: trimmed,
      friends,
      friendRequests: [],
      globalUsers: getGlobalUsers(), // Gửi toàn bộ user online để làm chấm xanh
      groups: myGroups,
    });

    socket.broadcast.emit("global_user_joined", trimmed);
    io.emit("global_users_snapshot", getGlobalUsers());
  });

  /* --- KẾT BẠN (DANH BẠ) --- */
  socket.on("send_friend_request", (toUsername) => {
    const sender = socket.username;
    const receiverSocketId = userSockets[toUsername];
    if (!receiverSocketId || !users[receiverSocketId]) return;

    const receiverData = users[receiverSocketId];
    if (
      receiverData.friends.includes(sender) ||
      receiverData.friendRequests.includes(sender)
    )
      return;

    receiverData.friendRequests.push(sender);
    io.to(receiverSocketId).emit("receive_friend_request", sender);
  });

  socket.on("accept_friend_request", (fromUsername) => {
    const me = socket.username;
    const myData = users[socket.id];
    if (!me || !myData) return;
    const senderSocketId = userSockets[fromUsername];

    myData.friendRequests = myData.friendRequests.filter(
      (u) => u !== fromUsername,
    );

    if (senderSocketId && users[senderSocketId]) {
      const senderData = users[senderSocketId];
      if (!myData.friends.includes(fromUsername))
        myData.friends.push(fromUsername);
      if (!senderData.friends.includes(me)) senderData.friends.push(me);

      const accounts = readAccounts();
      if (accounts[me] && !accounts[me].friends.includes(fromUsername)) {
        accounts[me].friends.push(fromUsername);
      }
      if (
        accounts[fromUsername] &&
        !accounts[fromUsername].friends.includes(me)
      ) {
        accounts[fromUsername].friends.push(me);
      }
      saveAccounts(accounts);

      socket.emit("friend_added", fromUsername);
      io.to(senderSocketId).emit("friend_added", me);
    }
  });

  /* --- PRIVATE MESSAGE --- */
  socket.on("private_message", ({ receiver, message, file, replyTo }) => {
    const sender = socket.username;
    if (!sender || !receiver) return;

    const myData = users[socket.id];
    if (!myData || !myData.friends.includes(receiver)) {
      return socket.emit(
        "sys_error",
        "Phải kết bạn mới có thể nhắn tin cá nhân.",
      );
    }

    const msg = {
      id: uuidv4(),
      type: "dm",
      sender,
      receiver,
      message: message || "",
      file: file || null,
      replyTo: replyTo || null,
      time: ts(),
      recalled: false,
      status: { sentAt: ts(), deliveredAt: null, seenAt: null },
    };

    const key = dmKey(sender, receiver);
    if (!messages[key]) messages[key] = [];
    messages[key].push(msg);
    saveChatState();

    socket.emit("receive_message", msg);
    const recvSocketId = userSockets[receiver];
    if (recvSocketId) {
      io.to(recvSocketId).emit("receive_message", msg);
      markDelivered(msg);
      socket.emit("message_status_update", {
        messageId: msg.id,
        status: msg.status,
      });
      saveChatState();
    }
  });

  socket.on("typing_dm", ({ receiver, isTyping }) => {
    const sender = socket.username;
    if (!sender || !receiver || !isFriend(sender, receiver)) return;
    const recvSocketId = userSockets[receiver];
    if (!recvSocketId) return;
    io.to(recvSocketId).emit("typing_dm", { sender, isTyping: !!isTyping });
  });

  socket.on("get_dm_history", ({ with: peer }) => {
    const key = dmKey(socket.username, peer);
    const roomMessages = messages[key] || [];
    roomMessages.forEach((msg) => {
      if (
        msg.type === "dm" &&
        msg.receiver === socket.username &&
        msg.sender === peer &&
        !msg.status?.seenAt
      ) {
        markSeen(msg);
        const senderSocketId = userSockets[msg.sender];
        if (senderSocketId) {
          io.to(senderSocketId).emit("message_status_update", {
            messageId: msg.id,
            status: msg.status,
          });
        }
      }
    });
    socket.emit("chat_history", {
      roomKey: key,
      messages: roomMessages,
    });
    saveChatState();
  });

  socket.on("recall_dm_message", ({ peer, messageId }) => {
    const sender = socket.username;
    if (!sender || !peer || !messageId) return;
    const key = dmKey(sender, peer);
    const roomMessages = messages[key] || [];
    const msg = roomMessages.find((m) => m.id === messageId);
    if (!msg || msg.sender !== sender || msg.recalled) return;

    msg.recalled = true;
    msg.message = "";
    msg.file = null;
    msg.replyTo = null;
    msg.recalledAt = ts();

    const peerSocketId = userSockets[peer];
    socket.emit("message_recalled", { messageId, roomKey: key });
    if (peerSocketId) {
      io.to(peerSocketId).emit("message_recalled", { messageId, roomKey: key });
    }
    saveChatState();
  });

  socket.on("mark_dm_seen", ({ peer }) => {
    const me = socket.username;
    if (!me || !peer) return;
    const key = dmKey(me, peer);
    const roomMessages = messages[key] || [];
    roomMessages.forEach((msg) => {
      if (
        msg.type === "dm" &&
        msg.receiver === me &&
        msg.sender === peer &&
        !msg.status?.seenAt
      ) {
        markSeen(msg);
        const senderSocketId = userSockets[msg.sender];
        if (senderSocketId) {
          io.to(senderSocketId).emit("message_status_update", {
            messageId: msg.id,
            status: msg.status,
          });
        }
      }
    });
    saveChatState();
  });

  /* --- GROUPS --- */
  socket.on("create_group", ({ name, members }) => {
    const creator = socket.username;
    if (!creator || !name.trim()) return;

    const gid = uuidv4();
    const allMembers = [...new Set([creator, ...members])];

    groups[gid] = {
      id: gid,
      name: name.trim().slice(0, 40),
      creator,
      members: allMembers,
      createdAt: ts(),
    };

    const key = groupKey(gid);
    messages[key] = [
      {
        id: uuidv4(),
        type: "system",
        message: `${creator} đã tạo nhóm "${name.trim()}"`,
        time: ts(),
      },
    ];

    allMembers.forEach((uname) => {
      const sId = userSockets[uname];
      if (sId) {
        const userGroups = Object.values(groups).filter((g) =>
          g.members.includes(uname),
        );
        io.to(sId).emit("group_created", {
          group: groups[gid],
          groups: userGroups,
        });
      }
    });
    saveChatState();
  });

  socket.on("group_message", ({ groupId, message, file, replyTo }) => {
    const sender = socket.username;
    const group = groups[groupId];
    if (!sender || !group || !group.members.includes(sender)) return;

    const msg = {
      id: uuidv4(),
      type: "group",
      groupId,
      sender,
      message: message || "",
      file: file || null,
      replyTo: replyTo || null,
      time: ts(),
      recalled: false,
    };

    const key = groupKey(groupId);
    if (!messages[key]) messages[key] = [];
    messages[key].push(msg);
    saveChatState();

    group.members.forEach((uname) => {
      const sId = userSockets[uname];
      if (sId) io.to(sId).emit("receive_group_message", msg);
    });
    saveChatState();
  });

  socket.on("recall_group_message", ({ groupId, messageId }) => {
    const sender = socket.username;
    const group = groups[groupId];
    if (!sender || !group || !group.members.includes(sender) || !messageId) return;
    const key = groupKey(groupId);
    const roomMessages = messages[key] || [];
    const msg = roomMessages.find((m) => m.id === messageId);
    if (!msg || msg.sender !== sender || msg.recalled) return;

    msg.recalled = true;
    msg.message = "";
    msg.file = null;
    msg.replyTo = null;
    msg.recalledAt = ts();

    group.members.forEach((uname) => {
      const sId = userSockets[uname];
      if (sId)
        io.to(sId).emit("group_message_recalled", { groupId, messageId });
    });
  });

  socket.on("typing_group", ({ groupId, isTyping }) => {
    const sender = socket.username;
    const group = groups[groupId];
    if (!sender || !group || !group.members.includes(sender)) return;
    group.members.forEach((uname) => {
      if (uname === sender) return;
      const sId = userSockets[uname];
      if (sId) {
        io.to(sId).emit("typing_group", {
          groupId,
          sender,
          isTyping: !!isTyping,
        });
      }
    });
  });

  socket.on("invite_to_group", ({ groupId, username }) => {
    const inviter = socket.username;
    const group = groups[groupId];
    if (!inviter || !group || !username) return;
    if (!group.members.includes(inviter)) return;
    if (!accountExists(username)) return;
    if (group.members.includes(username)) return;
    if (!isFriend(inviter, username)) return;

    group.members.push(username);

    const key = groupKey(groupId);
    if (!messages[key]) messages[key] = [];
    const sysMsg = {
      id: uuidv4(),
      type: "system",
      groupId,
      message: `${inviter} đã mời ${username} vào nhóm`,
      time: ts(),
    };
    messages[key].push(sysMsg);

    group.members.forEach((uname) => {
      const sId = userSockets[uname];
      if (sId) {
        const userGroups = Object.values(groups).filter((g) =>
          g.members.includes(uname),
        );
        io.to(sId).emit("group_created", {
          group,
          groups: userGroups,
        });
        io.to(sId).emit("receive_group_message", sysMsg);
      }
    });
    saveChatState();
  });

  socket.on("call_offer", ({ to, offer }) => {
    const from = socket.username;
    if (!from || !to || !offer || !isFriend(from, to)) return;
    const recvSocketId = userSockets[to];
    if (!recvSocketId) return socket.emit("call_unavailable", { to });
    io.to(recvSocketId).emit("call_offer", { from, offer });
  });

  socket.on("call_answer", ({ to, answer }) => {
    const from = socket.username;
    if (!from || !to || !answer || !isFriend(from, to)) return;
    const recvSocketId = userSockets[to];
    if (recvSocketId) io.to(recvSocketId).emit("call_answer", { from, answer });
  });

  socket.on("call_ice", ({ to, candidate }) => {
    const from = socket.username;
    if (!from || !to || !candidate || !isFriend(from, to)) return;
    const recvSocketId = userSockets[to];
    if (recvSocketId)
      io.to(recvSocketId).emit("call_ice", { from, candidate });
  });

  socket.on("call_end", ({ to }) => {
    const from = socket.username;
    if (!from || !to || !isFriend(from, to)) return;
    const recvSocketId = userSockets[to];
    if (recvSocketId) io.to(recvSocketId).emit("call_end", { from });

    const key = dmKey(from, to);
    if (!messages[key]) messages[key] = [];
    const logMsg = {
      id: uuidv4(),
      type: "call_log",
      sender: from,
      receiver: to,
      message: `${from} đã kết thúc cuộc gọi video`,
      time: ts(),
    };
    messages[key].push(logMsg);
    socket.emit("receive_message", logMsg);
    if (recvSocketId) io.to(recvSocketId).emit("receive_message", logMsg);
    saveChatState();
  });

  socket.on("caro_invite", ({ to }) => {
    const from = socket.username;
    if (!from || !to || !isFriend(from, to)) return;
    const recvSocketId = userSockets[to];
    if (!recvSocketId) return;
    io.to(recvSocketId).emit("caro_invite", { from });
  });

  socket.on("caro_accept", ({ withUser }) => {
    const me = socket.username;
    const peer = withUser;
    if (!me || !peer || !isFriend(me, peer)) return;
    const peerSocketId = userSockets[peer];
    if (!peerSocketId) return;
    const gameId = uuidv4();
    caroGames[gameId] = {
      id: gameId,
      players: [me, peer],
      board: Array(15)
        .fill(null)
        .map(() => Array(15).fill("")),
      turn: me,
      symbols: { [me]: "X", [peer]: "O" },
      winner: "",
    };
    io.to(socket.id).emit("caro_start", {
      gameId,
      yourSymbol: "X",
      turn: me,
      opponent: peer,
    });
    io.to(peerSocketId).emit("caro_start", {
      gameId,
      yourSymbol: "O",
      turn: me,
      opponent: me,
    });
  });

  socket.on("caro_move", ({ gameId, x, y }) => {
    const me = socket.username;
    const game = caroGames[gameId];
    if (!game || game.winner || game.turn !== me) return;
    if (x < 0 || x >= 15 || y < 0 || y >= 15) return;
    if (game.board[y][x]) return;
    const symbol = game.symbols[me];
    game.board[y][x] = symbol;

    const dirs = [
      [1, 0],
      [0, 1],
      [1, 1],
      [1, -1],
    ];
    const inBoard = (cx, cy) => cx >= 0 && cx < 15 && cy >= 0 && cy < 15;
    const countDir = (dx, dy) => {
      let c = 0;
      let cx = x + dx;
      let cy = y + dy;
      while (inBoard(cx, cy) && game.board[cy][cx] === symbol) {
        c += 1;
        cx += dx;
        cy += dy;
      }
      return c;
    };
    const win = dirs.some(([dx, dy]) => 1 + countDir(dx, dy) + countDir(-dx, -dy) >= 5);

    if (win) {
      game.winner = me;
    } else {
      const next = game.players.find((u) => u !== me);
      game.turn = next || me;
    }

    game.players.forEach((u) => {
      const sId = userSockets[u];
      if (sId) {
        io.to(sId).emit("caro_state", {
          gameId,
          board: game.board,
          turn: game.turn,
          winner: game.winner,
        });
      }
    });
  });

  socket.on("caro_leave", ({ gameId }) => {
    const me = socket.username;
    const game = caroGames[gameId];
    if (!game || !me || !game.players.includes(me)) return;
    const opponent = game.players.find((u) => u !== me);
    if (opponent && userSockets[opponent]) {
      io.to(userSockets[opponent]).emit("caro_end", { gameId, winner: opponent });
    }
    delete caroGames[gameId];
  });

  socket.on("call_reject", ({ to }) => {
    const from = socket.username;
    if (!from || !to || !isFriend(from, to)) return;
    const recvSocketId = userSockets[to];
    if (recvSocketId) io.to(recvSocketId).emit("call_reject", { from });
  });

  socket.on("get_group_history", ({ groupId }) => {
    const key = groupKey(groupId);
    socket.emit("group_history", { groupId, messages: messages[key] || [] });
  });

  /* --- DISCONNECT --- */
  socket.on("disconnect", () => {
    const user = users[socket.id];
    if (user) {
      const uname = user.username;
      Object.entries(caroGames).forEach(([gid, game]) => {
        if (game.players.includes(uname)) {
          const opponent = game.players.find((u) => u !== uname);
          if (opponent && userSockets[opponent]) {
            io.to(userSockets[opponent]).emit("caro_end", { gameId: gid, winner: opponent });
          }
          delete caroGames[gid];
        }
      });
      delete users[socket.id];
      delete userSockets[uname];
      io.emit("global_user_left", uname);
      io.emit("global_users_snapshot", getGlobalUsers());
    }
  });
});

const PORT = process.env.PORT || 3000;

async function startServer() {
  ensureUsersFile();
  await connectMongo();
  await hydrateFromMongoToFiles();
  loadChatIntoMemory();
  server.listen(PORT, () =>
    console.log(`✅ ZaloApp running → http://localhost:${PORT}`),
  );
}

startServer();
