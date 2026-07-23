const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");
const { randomUUID } = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, "public")));

const DECK_SIZE = 25; // number of card images available: card01.png ... card25.png
const HAND_SIZE = 3;

// rooms keyed by 4-letter code
const rooms = new Map();

function makeRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  let code;
  do {
    code = Array.from(
      { length: 4 },
      () => chars[Math.floor(Math.random() * chars.length)],
    ).join("");
  } while (rooms.has(code));
  return code;
}

function shuffledDeck() {
  const deck = Array.from({ length: DECK_SIZE }, (_, i) => i + 1);
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function newRoom(hostSocketId) {
  const code = makeRoomCode();
  const room = {
    code,
    hostSocketId,
    players: [], // {id, socketId, name, order, score}
    phase: "lobby", // lobby, topic, playing, reveal, voting, scoring, gameover
    round: 0,
    totalRounds: 0,
    deck: [],
    hands: {}, // playerId -> [cardId]
    board: [], // {playerId, cardId, subRound}
    subRound: 1,
    playOrder: [], // array of playerIds, rotated starting at setter, used for laying + explaining
    turnPos: 0,
    explainPos: 0,
    setterId: null,
    outsiderId: null,
    topic: null,
    votes: {}, // playerId -> votedForId
    lastResult: null, // {outsiderId, correctVoters:[], pointsAwarded:{}}
  };
  rooms.set(code, room);
  return room;
}

function getPlayer(room, playerId) {
  return room.players.find((p) => p.id === playerId);
}

function orderedPlayers(room) {
  return [...room.players].sort((a, b) => a.order - b.order);
}

function startRound(room) {
  room.round += 1;
  const ordered = orderedPlayers(room);
  const setter = ordered[(room.round - 1) % ordered.length];
  room.setterId = setter.id;

  const candidates = room.players.filter((p) => p.id !== setter.id);
  room.outsiderId =
    candidates[Math.floor(Math.random() * candidates.length)].id;

  room.deck = shuffledDeck();
  room.hands = {};
  room.players.forEach((p) => {
    room.hands[p.id] = room.deck.splice(0, HAND_SIZE);
  });

  room.board = [];
  room.subRound = 1;
  room.topic = null;
  room.votes = {};
  room.lastResult = null;

  const setterIdx = ordered.findIndex((p) => p.id === setter.id);
  room.playOrder = [
    ...ordered.slice(setterIdx),
    ...ordered.slice(0, setterIdx),
  ].map((p) => p.id);
  room.turnPos = 0;
  room.explainPos = 0;

  room.phase = "topic";
}

function currentTurnPlayerId(room) {
  return room.playOrder[room.turnPos];
}

function advanceTurn(room) {
  room.turnPos += 1;
  if (room.turnPos >= room.playOrder.length) {
    room.turnPos = 0;
    room.subRound += 1;
    if (room.subRound > 2) {
      room.phase = "reveal";
      room.explainPos = 0;
    }
  }
}

function computeScores(room) {
  const voters = room.players.filter((p) => p.id !== room.outsiderId);
  const correctVoters = voters.filter(
    (p) => room.votes[p.id] === room.outsiderId,
  );
  const pointsAwarded = {};
  if (correctVoters.length > 0) {
    correctVoters.forEach((p) => {
      p.score += 1;
      pointsAwarded[p.id] = 1;
    });
  } else {
    const outsider = getPlayer(room, room.outsiderId);
    const gained = voters.length; // everyone voted wrong
    outsider.score += gained;
    pointsAwarded[outsider.id] = gained;
  }
  room.lastResult = {
    outsiderId: room.outsiderId,
    votes: { ...room.votes },
    correctVoterIds: correctVoters.map((p) => p.id),
    pointsAwarded,
  };
  room.phase = "scoring";
}

// ---- sanitized views ----

function hostView(room) {
  return {
    code: room.code,
    phase: room.phase,
    round: room.round,
    totalRounds: room.totalRounds,
    players: orderedPlayers(room).map((p) => ({
      id: p.id,
      name: p.name,
      order: p.order,
      score: p.score,
    })),
    setterId: room.setterId,
    outsiderId:
      room.phase === "reveal" ||
      room.phase === "scoring" ||
      room.phase === "gameover"
        ? room.outsiderId
        : null,
    topic:
      room.phase === "reveal" ||
      room.phase === "scoring" ||
      room.phase === "gameover"
        ? room.topic
        : null,
    board: room.board.map((b) => ({
      ...b,
      name: getPlayer(room, b.playerId)?.name,
    })),
    subRound: room.subRound,
    currentTurnPlayerId:
      room.phase === "playing" ? currentTurnPlayerId(room) : null,
    explainPlayerId:
      room.phase === "reveal" ? room.playOrder[room.explainPos] : null,
    explainDone:
      room.phase === "reveal"
        ? room.explainPos >= room.playOrder.length
        : false,
    votesCount: Object.keys(room.votes).length,
    playerCount: room.players.length,
    lastResult: room.lastResult,
  };
}

function playerView(room, playerId) {
  const me = getPlayer(room, playerId);
  if (!me) return null;
  const isOutsider = room.outsiderId === playerId;
  const isSetter = room.setterId === playerId;
  const knowsTopic =
    room.phase !== "lobby" && room.phase !== "topic" ? true : !isOutsider;
  return {
    code: room.code,
    phase: room.phase,
    round: room.round,
    totalRounds: room.totalRounds,
    me: { id: me.id, name: me.name, order: me.order, score: me.score },
    players: orderedPlayers(room).map((p) => ({
      id: p.id,
      name: p.name,
      order: p.order,
      score: p.score,
    })),
    hand: room.hands[playerId] || [],
    isSetter,
    isOutsider,
    topic:
      room.phase === "topic" || room.phase === "playing"
        ? isOutsider
          ? null
          : room.topic
        : knowsTopic
          ? room.topic
          : null,
    isMyTurn:
      room.phase === "playing" && currentTurnPlayerId(room) === playerId,
    board: room.board.map((b) => ({
      ...b,
      name: getPlayer(room, b.playerId)?.name,
    })),
    hasVoted: Object.prototype.hasOwnProperty.call(room.votes, playerId),
    lastResult:
      room.phase === "scoring" || room.phase === "gameover"
        ? room.lastResult
        : null,
  };
}

function broadcast(room) {
  io.to(room.hostSocketId).emit("room:hostUpdate", hostView(room));
  room.players.forEach((p) => {
    if (p.socketId)
      io.to(p.socketId).emit("room:playerUpdate", playerView(room, p.id));
  });
}

io.on("connection", (socket) => {
  socket.on("host:createRoom", () => {
    const room = newRoom(socket.id);
    socket.join(room.code);
    socket.data.role = "host";
    socket.data.roomCode = room.code;
    socket.emit("room:created", { code: room.code });
    broadcast(room);
  });

  socket.on("player:join", ({ code, name }) => {
    const room = rooms.get((code || "").toUpperCase());
    if (!room) return socket.emit("error:msg", "ไม่พบห้องนี้");
    if (room.phase !== "lobby")
      return socket.emit("error:msg", "เกมเริ่มไปแล้ว ไม่สามารถเข้าร่วมได้");
    // cap players so a round never needs more cards than the deck has (5 cards used per player per round)
    if (room.players.length >= Math.floor(DECK_SIZE / 5)) {
      return socket.emit(
        "error:msg",
        `ห้องเต็มแล้ว (สูงสุด ${Math.floor(DECK_SIZE / 5)} คนต่อไพ่ ${DECK_SIZE} ใบ)`,
      );
    }
    const player = {
      id: randomUUID(),
      socketId: socket.id,
      name: (name || "ผู้เล่น").slice(0, 20),
      order: room.players.length,
      score: 0,
    };
    room.players.push(player);
    socket.join(room.code);
    socket.data.role = "player";
    socket.data.roomCode = room.code;
    socket.data.playerId = player.id;
    socket.emit("room:joined", { code: room.code, playerId: player.id });
    broadcast(room);
  });

  socket.on("host:startGame", () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostSocketId !== socket.id) return;
    if (room.players.length < 3)
      return socket.emit("error:msg", "ต้องมีผู้เล่นอย่างน้อย 3 คน");
    room.totalRounds = room.players.length;
    room.round = 0;
    startRound(room);
    broadcast(room);
  });

  socket.on("setter:submitTopic", ({ topic }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const playerId = socket.data.playerId;
    if (room.phase !== "topic" || room.setterId !== playerId) return;
    const clean = (topic || "").trim().slice(0, 60);
    if (!clean) return socket.emit("error:msg", "กรุณาใส่โจทย์");
    room.topic = clean;
    room.phase = "playing";
    broadcast(room);
  });

  socket.on("player:playCard", ({ cardId }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const playerId = socket.data.playerId;
    if (room.phase !== "playing") return;
    if (currentTurnPlayerId(room) !== playerId)
      return socket.emit("error:msg", "ยังไม่ถึงตาคุณ");
    const hand = room.hands[playerId] || [];
    const idx = hand.indexOf(cardId);
    if (idx === -1) return socket.emit("error:msg", "ไพ่ใบนี้ไม่อยู่ในมือคุณ");
    hand.splice(idx, 1);
    room.board.push({ playerId, cardId, subRound: room.subRound });
    if (room.deck.length > 0) {
      hand.push(room.deck.shift());
    }
    room.hands[playerId] = hand;
    advanceTurn(room);
    broadcast(room);
  });

  socket.on("host:nextExplain", () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostSocketId !== socket.id) return;
    if (room.phase !== "reveal") return;
    if (room.explainPos < room.playOrder.length) room.explainPos += 1;
    broadcast(room);
  });

  socket.on("host:startVoting", () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostSocketId !== socket.id) return;
    if (room.phase !== "reveal") return;
    room.phase = "voting";
    room.votes = {};
    broadcast(room);
  });

  socket.on("player:vote", ({ votedForId }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const playerId = socket.data.playerId;
    if (room.phase !== "voting") return;
    if (votedForId === playerId)
      return socket.emit("error:msg", "โหวตตัวเองไม่ได้");
    if (!getPlayer(room, votedForId)) return;
    room.votes[playerId] = votedForId;
    if (Object.keys(room.votes).length >= room.players.length) {
      computeScores(room);
    }
    broadcast(room);
  });

  socket.on("host:nextRound", () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostSocketId !== socket.id) return;
    if (room.phase !== "scoring") return;
    if (room.round >= room.totalRounds) {
      room.phase = "gameover";
    } else {
      startRound(room);
    }
    broadcast(room);
  });

  socket.on("host:restart", () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostSocketId !== socket.id) return;
    room.players.forEach((p) => (p.score = 0));
    room.phase = "lobby";
    room.round = 0;
    broadcast(room);
  });

  socket.on("disconnect", () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    if (socket.data.role === "host") {
      // host disconnected: keep room alive briefly; simplest: leave as-is
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Detective Club server running on http://localhost:${PORT}`);
  console.log(`Host screen:  http://localhost:${PORT}/host.html`);
  console.log(`Player join:  http://localhost:${PORT}/player.html`);
});
