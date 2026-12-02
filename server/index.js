const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { CATEGORIES, TRUTH_CARDS, DARE_CARDS } = require('../data/party');

const H5_PATH = path.join(__dirname, 'h5.html');
const PORT = process.env.PORT || 3000;
const rooms = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    if (now - room.updatedAt > 12 * 60 * 60 * 1000) {
      rooms.delete(code);
    }
  }
}, 30 * 60 * 1000);

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 64) {
        reject(new Error('Body too large'));
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function formatTime() {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function pushMessage(room, { senderId = 'system', senderName = '系统', senderAvatar = '', msgType = 'text', text, isSystem = false }) {
  room.messages.push({
    id: 'm_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5),
    senderId,
    senderName,
    senderAvatar,
    msgType, // 'text' | 'sticker'
    text,
    time: formatTime(),
    isSystem
  });
  if (room.messages.length > 60) {
    room.messages = room.messages.slice(-60);
  }
}

function judgeRps(aChoice, bChoice) {
  if (aChoice === bChoice) return 0;
  if (
    (aChoice === 'rock' && bChoice === 'scissors') ||
    (aChoice === 'scissors' && bChoice === 'paper') ||
    (aChoice === 'paper' && bChoice === 'rock')
  ) {
    return 1;
  }
  return -1;
}

const CHOICE_LABEL = {
  rock: '✊ 石头',
  scissors: '✌️ 剪刀',
  paper: '✋ 布'
};

function maskDuel(duel, viewerId) {
  if (!duel) return null;
  const entries = duel.picks || {};
  const pickedIds = Object.keys(entries);
  if (duel.status === 'picking') {
    const maskedPicks = {};
    for (const pid of pickedIds) {
      maskedPicks[pid] = pid === viewerId ? entries[pid] : 'hidden';
    }
    return {
      status: 'picking',
      picks: maskedPicks,
      pickedCount: pickedIds.length,
      resultText: '',
      loserId: '',
      loserName: ''
    };
  }
  return {
    status: duel.status,
    picks: entries,
    pickedCount: pickedIds.length,
    resultText: duel.resultText,
    loserId: duel.loserId,
    loserName: duel.loserName
  };
}

function serializeRoom(room, viewerId) {
  return {
    code: room.code,
    category: room.category,
    drawMode: room.drawMode,
    currentCard: room.currentCard,
    players: room.players,
    round: room.round,
    rps: maskDuel(room.rps, viewerId),
    dice: maskDuel(room.dice, viewerId),
    messages: room.messages,
    updatedAt: room.updatedAt
  };
}

function drawFromPool(room, type, category) {
  const catId = CATEGORIES.some((c) => c.id === category) ? category : room.category;
  const pool = type === 'truth' ? TRUTH_CARDS[catId] : DARE_CARDS[catId];
  if (!pool || pool.length === 0) return null;

  const key = `${catId}_${type}`;
  if (!room.used[key]) room.used[key] = [];
  const currentText = room.currentCard ? room.currentCard.text : '';

  let candidates = pool.filter((t) => !room.used[key].includes(t) && t !== currentText);
  if (candidates.length === 0) {
    room.used[key] = [];
    candidates = pool.filter((t) => t !== currentText);
    if (candidates.length === 0) candidates = pool;
  }

  const picked = candidates[Math.floor(Math.random() * candidates.length)];
  room.used[key].push(picked);
  return picked;
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    return sendJson(res, 204, {});
  }

  const parsedUrl = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = parsedUrl.pathname;

  try {
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const html = fs.readFileSync(H5_PATH, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    if (req.method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, { ok: true, rooms: rooms.size });
    }

    if (req.method === 'GET' && pathname === '/api/data') {
      return sendJson(res, 200, {
        ok: true,
        wheelPresets: require('../data/party').WHEEL_PRESETS,
        categories: CATEGORIES,
        truthCards: TRUTH_CARDS,
        dareCards: DARE_CARDS
      });
    }

    if (req.method === 'GET' && pathname === '/room/state') {
      const code = (parsedUrl.searchParams.get('code') || '').trim();
      const playerId = (parsedUrl.searchParams.get('playerId') || '').trim();
      const room = rooms.get(code);
      if (!room) {
        return sendJson(res, 404, { ok: false, error: '房间不存在或已解散' });
      }
      return sendJson(res, 200, { ok: true, room: serializeRoom(room, playerId) });
    }

    if (req.method !== 'POST') {
      return sendJson(res, 404, { ok: false, error: 'Not found' });
    }

    const body = await readBody(req);

    if (pathname === '/room/create') {
      const { playerId, playerName, playerAvatar = '', category } = body;
      if (!playerId || !playerName) {
        return sendJson(res, 400, { ok: false, error: '缺少玩家信息' });
      }
      let code = String(Math.floor(100000 + Math.random() * 900000));
      while (rooms.has(code)) {
        code = String(Math.floor(100000 + Math.random() * 900000));
      }
      const catId = CATEGORIES.some((c) => c.id === category) ? category : 'icebreak';
      const room = {
        code,
        category: catId,
        drawMode: 'split', // 'split' | 'mixed'
        currentCard: null,
        players: [{ id: playerId, name: playerName, avatar: playerAvatar }],
        round: 0,
        used: {},
        rps: { status: 'picking', picks: {}, resultText: '', loserId: '', loserName: '' },
        dice: { status: 'picking', picks: {}, resultText: '', loserId: '', loserName: '' },
        messages: [],
        updatedAt: Date.now()
      };
      pushMessage(room, { text: `${playerName} 创建了双人房间，等待好友加入`, isSystem: true });
      rooms.set(code, room);
      return sendJson(res, 200, { ok: true, room: serializeRoom(room, playerId) });
    }

    if (pathname === '/room/join') {
      const { roomCode, playerId, playerName, playerAvatar = '' } = body;
      const room = rooms.get(String(roomCode || '').trim());
      if (!room) {
        return sendJson(res, 404, { ok: false, error: '房间不存在或已关闭' });
      }
      const idx = room.players.findIndex((p) => p.id === playerId);
      if (idx >= 0) {
        room.players[idx].name = playerName;
        if (playerAvatar) room.players[idx].avatar = playerAvatar;
      } else {
        if (room.players.length >= 2) {
          return sendJson(res, 403, { ok: false, error: '该房间已满（仅限2人联机）' });
        }
        room.players.push({ id: playerId, name: playerName, avatar: playerAvatar });
        pushMessage(room, { text: `${playerName} 加入了房间，双人已就位！`, isSystem: true });
      }
      room.updatedAt = Date.now();
      return sendJson(res, 200, { ok: true, room: serializeRoom(room, playerId) });
    }

    const { roomCode, playerId, playerName, playerAvatar = '' } = body;
    const room = rooms.get(String(roomCode || '').trim());
    if (!room) {
      return sendJson(res, 404, { ok: false, error: '房间不存在或已关闭' });
    }

    if (pathname === '/room/category') {
      const { category, drawMode } = body;
      const cat = CATEGORIES.find((c) => c.id === category);
      if (cat) {
        room.category = cat.id;
        pushMessage(room, { text: `${playerName} 切换题库为「${cat.shortLabel}」`, isSystem: true });
      }
      if (drawMode === 'split' || drawMode === 'mixed') {
        room.drawMode = drawMode;
      }
      room.updatedAt = Date.now();
      return sendJson(res, 200, { ok: true, room: serializeRoom(room, playerId) });
    }

    if (pathname === '/room/draw') {
      const type = body.type === 'dare' ? 'dare' : 'truth';
      const picked = drawFromPool(room, type, body.category);
      if (!picked) {
        return sendJson(res, 400, { ok: false, error: '题库为空' });
      }
      room.round += 1;
      room.currentCard = {
        type,
        text: picked,
        drawer: playerName,
        category: room.category,
        round: room.round
      };
      pushMessage(room, {
        text: `${playerName} 抽了一张${type === 'truth' ? '真心话' : '大冒险'}`,
        isSystem: true
      });
      room.updatedAt = Date.now();
      return sendJson(res, 200, { ok: true, room: serializeRoom(room, playerId) });
    }

    if (pathname === '/room/skip') {
      room.currentCard = null;
      pushMessage(room, { text: `${playerName} 不敢做，喝半杯跳过 🥃`, isSystem: true });
      room.updatedAt = Date.now();
      return sendJson(res, 200, { ok: true, room: serializeRoom(room, playerId) });
    }

    if (pathname === '/room/rps/start') {
      room.rps = { status: 'picking', picks: {}, resultText: '', loserId: '', loserName: '' };
      pushMessage(room, { text: `${playerName} 发起了新一轮猜拳，快来出拳！`, isSystem: true });
      room.updatedAt = Date.now();
      return sendJson(res, 200, { ok: true, room: serializeRoom(room, playerId) });
    }

    if (pathname === '/room/rps/pick') {
      const { choice } = body;
      if (!CHOICE_LABEL[choice]) {
        return sendJson(res, 400, { ok: false, error: '无效的出拳' });
      }
      if (!room.rps || room.rps.status !== 'picking') {
        room.rps = { status: 'picking', picks: {}, resultText: '', loserId: '', loserName: '' };
      }
      room.rps.picks[playerId] = choice;

      const pickEntries = Object.entries(room.rps.picks);
      if (pickEntries.length >= 2) {
        const [p1Id, p1Choice] = pickEntries[0];
        const [p2Id, p2Choice] = pickEntries[1];
        const p1 = room.players.find((p) => p.id === p1Id) || { id: p1Id, name: '玩家1' };
        const p2 = room.players.find((p) => p.id === p2Id) || { id: p2Id, name: '玩家2' };
        const resJudge = judgeRps(p1Choice, p2Choice);

        room.rps.status = 'revealed';
        if (resJudge === 0) {
          const loser = Math.random() < 0.5 ? p1 : p2;
          room.rps.loserId = loser.id;
          room.rps.loserName = loser.name;
          room.rps.resultText = `平局(${CHOICE_LABEL[p1Choice]})！随机抽中 ${loser.name} 抽一题`;
        } else {
          const winner = resJudge === 1 ? p1 : p2;
          const loser = resJudge === 1 ? p2 : p1;
          room.rps.loserId = loser.id;
          room.rps.loserName = loser.name;
          room.rps.resultText = `${winner.name}(${CHOICE_LABEL[resJudge === 1 ? p1Choice : p2Choice]}) 赢了！请 ${loser.name}(${CHOICE_LABEL[resJudge === 1 ? p2Choice : p1Choice]}) 抽一题`;
        }
        pushMessage(room, { text: `✊✌️✋ ${room.rps.resultText}`, isSystem: true });
      } else {
        pushMessage(room, { text: `${playerName} 已出拳，等待对方出拳...`, isSystem: true });
      }
      room.updatedAt = Date.now();
      return sendJson(res, 200, { ok: true, room: serializeRoom(room, playerId) });
    }

    if (pathname === '/room/dice/start') {
      room.dice = { status: 'picking', picks: {}, resultText: '', loserId: '', loserName: '' };
      pushMessage(room, { text: `${playerName} 发起了新一轮摇骰子比大小！`, isSystem: true });
      room.updatedAt = Date.now();
      return sendJson(res, 200, { ok: true, room: serializeRoom(room, playerId) });
    }

    if (pathname === '/room/dice/roll') {
      if (!room.dice || room.dice.status !== 'picking') {
        room.dice = { status: 'picking', picks: {}, resultText: '', loserId: '', loserName: '' };
      }
      if (!room.dice.picks[playerId]) {
        room.dice.picks[playerId] = Math.floor(Math.random() * 6) + 1;
      }

      const rollEntries = Object.entries(room.dice.picks);
      if (rollEntries.length >= 2) {
        const [p1Id, p1Val] = rollEntries[0];
        const [p2Id, p2Val] = rollEntries[1];
        const p1 = room.players.find((p) => p.id === p1Id) || { id: p1Id, name: '玩家1' };
        const p2 = room.players.find((p) => p.id === p2Id) || { id: p2Id, name: '玩家2' };

        room.dice.status = 'revealed';
        if (p1Val === p2Val) {
          const loser = Math.random() < 0.5 ? p1 : p2;
          room.dice.loserId = loser.id;
          room.dice.loserName = loser.name;
          room.dice.resultText = `骰子平局(都是 ${p1Val} 点)！随机抽中 ${loser.name} 抽一题`;
        } else {
          const winner = p1Val > p2Val ? p1 : p2;
          const loser = p1Val > p2Val ? p2 : p1;
          const wVal = Math.max(p1Val, p2Val);
          const lVal = Math.min(p1Val, p2Val);
          room.dice.loserId = loser.id;
          room.dice.loserName = loser.name;
          room.dice.resultText = `${winner.name}(${wVal}点) 赢了！请 ${loser.name}(${lVal}点) 抽一题`;
        }
        pushMessage(room, { text: `🎲 ${room.dice.resultText}`, isSystem: true });
      } else {
        pushMessage(room, { text: `${playerName} 已摇骰子，等待对方摇骰子...`, isSystem: true });
      }
      room.updatedAt = Date.now();
      return sendJson(res, 200, { ok: true, room: serializeRoom(room, playerId) });
    }

    if (pathname === '/room/chat') {
      const msgType = body.msgType === 'sticker' ? 'sticker' : 'text';
      const text = String(body.text || '').trim().slice(0, 120);
      if (!text) {
        return sendJson(res, 400, { ok: false, error: '消息不能为空' });
      }
      const pObj = room.players.find((p) => p.id === playerId);
      pushMessage(room, {
        senderId: playerId,
        senderName: playerName,
        senderAvatar: playerAvatar || (pObj && pObj.avatar) || '',
        msgType,
        text,
        isSystem: false
      });
      room.updatedAt = Date.now();
      return sendJson(res, 200, { ok: true, room: serializeRoom(room, playerId) });
    }

    if (pathname === '/room/leave') {
      room.players = room.players.filter((p) => p.id !== playerId);
      pushMessage(room, { text: `${playerName} 离开了房间`, isSystem: true });
      room.updatedAt = Date.now();
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { ok: false, error: '未知接口' });
  } catch (err) {
    console.error(err);
    return sendJson(res, 500, { ok: false, error: err.message || '服务器异常' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Tipsy Party server listening on http://0.0.0.0:${PORT}`);
});
