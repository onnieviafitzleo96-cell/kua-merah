const express = require('express');
const app = express();
const http = require('http').createServer(app);
const io = require('socket.io')(http, {
  pingTimeout: 30000,
  pingInterval: 10000
});
const fs = require('fs');
const path = require('path');

app.use(express.static(__dirname));

const BOT_NAMES = ['Oliver', 'Emma', 'Liam', 'Charlotte', 'Jack', 'Sophia', 'Henry', 'Amelia', 'James', 'Mia'];
const LEADERBOARD_FILE = path.join(__dirname, 'leaderboard.json');

let rooms = {};
let globalLeaderboard = {};

function loadLeaderboard() {
  try {
    if (fs.existsSync(LEADERBOARD_FILE)) {
      globalLeaderboard = JSON.parse(fs.readFileSync(LEADERBOARD_FILE, 'utf8'));
    }
  } catch (err) {
    console.error('Error loading leaderboard:', err);
  }
}

function saveLeaderboard() {
  try {
    fs.writeFileSync(LEADERBOARD_FILE, JSON.stringify(globalLeaderboard, null, 2));
  } catch (err) {
    console.error('Error saving leaderboard:', err);
  }
}

function updatePlayerScore(name, balance) {
  if (!name || name === 'Guest' || name === 'Player 1') return;
  const cleanName = name.trim();
  if (!cleanName) return;

  const currentBest = globalLeaderboard[cleanName] ? globalLeaderboard[cleanName].balance : -Infinity;
  if (balance > currentBest) {
    globalLeaderboard[cleanName] = {
      name: cleanName,
      balance,
      updatedAt: new Date().toISOString()
    };
    saveLeaderboard();
  }
}

function getTopLeaderboard() {
  return Object.values(globalLeaderboard)
    .sort((a, b) => b.balance - a.balance)
    .slice(0, 20);
}

loadLeaderboard();

function clearRoomTimers(room) {
  if (!room || !room.timers) return;
  while (room.timers.length > 0) {
    const t = room.timers.pop();
    clearTimeout(t);
    clearInterval(t);
  }
}

function scheduleRoomTimeout(room, fn, delayMs) {
  const id = setTimeout(() => {
    if (room && room.timers) {
      room.timers = room.timers.filter(x => x !== id);
    }
    fn();
  }, delayMs);
  room.timers.push(id);
  return id;
}

function createDeck() {
  const suits = ['♠', '♥', '♦', '♣'];
  const values = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
  const deck = [];
  for (const s of suits) {
    for (const v of values) {
      const isRed = (s === '♥' || s === '♦');
      let pts = 0;
      if (isRed) {
        if (['J', 'Q', 'K'].includes(v)) pts = 2;
        else if (v === 'A') pts = 1;
        else pts = parseInt(v, 10);
      }
      deck.push({
        suit: s,
        value: v,
        isRed,
        points: pts,
        rotation: 0,
        offsetX: 0,
        offsetY: 0,
        id: v + s
      });
    }
  }
  return deck.sort(() => Math.random() - 0.5);
}

function autoSortHand(hand) {
  if (!hand) return [];
  const rankOrder = { '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, '10': 10, 'J': 11, 'Q': 12, 'K': 13, 'A': 14 };
  const counts = {};
  for (const c of hand) {
    if (c) counts[c.value] = (counts[c.value] || 0) + 1;
  }
  return hand.sort((a, b) => {
    if (!a || !b) return 0;
    const isPairA = (counts[a.value] || 0) >= 2 ? 1 : 0;
    const isPairB = (counts[b.value] || 0) >= 2 ? 1 : 0;
    if (isPairA !== isPairB) return isPairB - isPairA;
    if (rankOrder[a.value] !== rankOrder[b.value]) return rankOrder[b.value] - rankOrder[a.value];
    return a.suit.localeCompare(b.suit);
  });
}

function checkFourPairs(hand) {
  if (!hand || hand.length !== 8) return false;
  const counts = {};
  for (const c of hand) {
    if (c) counts[c.value] = (counts[c.value] || 0) + 1;
  }
  let pairs = 0;
  for (const val in counts) {
    if (counts[val] === 2) pairs++;
    if (counts[val] === 4) pairs += 2;
  }
  return pairs === 4;
}

function calculatePayout(winningHand, isInstantWin) {
  if (isInstantWin) return 50;
  if (!winningHand) return 0;
  const redCount = winningHand.filter(c => c && c.isRed).length;
  const faceCount = winningHand.filter(c => c && ['J', 'Q', 'K'].includes(c.value)).length;
  const hasRedAce = winningHand.some(c => c && c.isRed && c.value === 'A');
  if (redCount === 0 || (redCount === 1 && hasRedAce) || faceCount === 8) return 50;
  return winningHand.reduce((sum, c) => sum + (c ? c.points : 0), 0);
}

function formatWinStory(room, playerIdx, isInstantWin) {
  const name = room.playerNames[playerIdx] || `Seat ${playerIdx + 1}`;
  if (isInstantWin) return `${name} opened with 4 pairs on the deal.`;
  const move = room.lastWinningMove;
  if (!move || move.seat !== playerIdx) return `${name} completed 4 pairs.`;
  const cardLabel = move.card ? `${move.card.value}${move.card.suit}` : 'a card';
  if (move.source === 'draw') return `${name} draws ${cardLabel} and completes the final pair.`;
  if (move.source === 'take') return `${name} takes ${cardLabel} from discard and completes the final pair.`;
  if (move.source === 'steal') return `${name} steals ${cardLabel} and completes the final pair.`;
  return `${name} completes the final pair.`;
}

function getOrCreateRoom(roomCode, isSolo) {
  if (!rooms[roomCode]) {
    const shuffledBots = [...BOT_NAMES].sort(() => 0.5 - Math.random());
    rooms[roomCode] = {
      roomCode,
      isSolo,
      deck: [],
      hands: [[], [], [], []],
      discardPile: [],
      turn: 0,
      winner: null,
      winReason: '',
      lastWinningMove: null,
      status: 'Ready to play.',
      actionLog: `Room ${roomCode} ready!`,
      botPool: shuffledBots,
      botDifficulty: 'normal',
      playerNames: ['Bot 1', 'Bot 2', 'Bot 3', 'Bot 4'],
      isHuman: [false, false, false, false],
      balances: [100.0, 100.0, 100.0, 100.0],
      gameEnded: true,
      sessionStopped: false,
      revealStage: 0,
      isDealing: false,
      roomTier: 10.0,
      players: [],
      lastWinnerIdx: 0,
      pendingSteal: null,
      takeCooldown: [null, null, null, null],
      hostId: null,
      roundCount: 0,
      roundHistory: [],
      stateSeq: 0,
      lastAction: null,
      timers: []
    };
  }
  return rooms[roomCode];
}

function getCleanRoomState(room) {
  return {
    stateSeq: room.stateSeq,
    lastAction: room.lastAction,
    roomCode: room.roomCode,
    isSolo: room.isSolo,
    hostId: room.hostId,
    deck: room.deck,
    hands: room.hands,
    discardPile: room.discardPile,
    turn: room.turn,
    winner: room.winner,
    winReason: room.winReason,
    status: room.status,
    actionLog: room.actionLog,
    playerNames: room.playerNames,
    isHuman: room.isHuman,
    balances: room.balances,
    botDifficulty: room.isSolo ? room.botDifficulty : 'normal',
    gameEnded: room.gameEnded,
    sessionStopped: room.sessionStopped,
    revealStage: room.revealStage,
    isDealing: room.isDealing,
    roomTier: room.roomTier,
    lastWinnerIdx: room.lastWinnerIdx,
    roundCount: room.roundCount,
    roundHistory: room.roundHistory
  };
}

function broadcastRoomState(room, lastAction = null) {
  if (!room) return;
  room.stateSeq += 1;
  if (lastAction) {
    room.lastAction = { ...lastAction, seq: room.stateSeq };
  }
  io.to(room.roomCode).emit('stateUpdate', getCleanRoomState(room));
}

function broadcastRoomList() {
  const roomList = [];
  for (const code in rooms) {
    const r = rooms[code];
    if (!r.isSolo && r.players.length > 0) {
      roomList.push({
        roomCode: r.roomCode,
        humanCount: r.players.length,
        tier: r.roomTier,
        isFull: r.players.length >= 4,
        gameEnded: r.gameEnded
      });
    }
  }
  io.emit('roomListUpdate', roomList);
}

function updateRoomRoster(room) {
  const names = ['Bot 1', 'Bot 2', 'Bot 3', 'Bot 4'];
  const isHumanFlags = [false, false, false, false];

  room.players.forEach((p) => {
    if (p.seat >= 0 && p.seat < 4) {
      names[p.seat] = p.name;
      isHumanFlags[p.seat] = true;
      room.balances[p.seat] = p.balance;
      updatePlayerScore(p.name, p.balance);
    }
  });

  for (let i = 0; i < 4; i++) {
    if (!isHumanFlags[i]) {
      names[i] = `${room.botPool[i]} (Bot)`;
      if (room.roundCount === 0 && room.gameEnded) {
        room.balances[i] = room.roomTier;
      }
    }
  }

  room.playerNames = names;
  room.isHuman = isHumanFlags;
  broadcastRoomState(room);
  broadcastRoomList();
}

function calculateSettlements(room) {
  const roundLogs = room.roundHistory.map((r) => ({
    roundNumber: r.roundNumber,
    winnerName: r.winnerName,
    winReason: r.winReason || '',
    totalWinnings: r.totalWinnings,
    perPlayerCost: r.perPlayerCost,
    payments: r.payments || []
  }));

  const sessionNet = [0, 0, 0, 0];
  room.roundHistory.forEach((r) => {
    if (r.netChanges) {
      r.netChanges.forEach((change, i) => {
        sessionNet[i] += change;
      });
    }
  });

  const netBalances = room.playerNames.map((name, i) => ({
    index: i,
    name,
    isHuman: room.isHuman[i],
    netChange: sessionNet[i]
  }));

  const debtors = netBalances.filter(p => p.netChange < -0.001).map(p => ({ ...p, amount: Math.abs(p.netChange) }));
  const creditors = netBalances.filter(p => p.netChange > 0.001).map(p => ({ ...p, amount: p.netChange }));
  debtors.sort((a, b) => b.amount - a.amount);
  creditors.sort((a, b) => b.amount - a.amount);

  const settlements = [];
  let d = 0;
  let c = 0;
  while (d < debtors.length && c < creditors.length) {
    const debtor = debtors[d];
    const creditor = creditors[c];
    const payment = Math.min(debtor.amount, creditor.amount);
    if (payment > 0.001) {
      settlements.push({
        fromIdx: debtor.index,
        fromName: debtor.name,
        toIdx: creditor.index,
        toName: creditor.name,
        amount: payment
      });
    }
    debtor.amount -= payment;
    creditor.amount -= payment;
    if (debtor.amount <= 0.001) d++;
    if (creditor.amount <= 0.001) c++;
  }

  const playerSummaries = room.playerNames.map((name, idx) => ({
    name,
    netChange: sessionNet[idx],
    pays: settlements.filter(s => s.fromIdx === idx),
    receives: settlements.filter(s => s.toIdx === idx)
  }));

  return {
    roundCount: room.roundCount,
    roundLogs,
    playerSummaries,
    settlements,
    netBalances
  };
}

function checkForOutOfTurnInterception(room, discarderIdx, discardedCard) {
  const waitingWinners = [];
  for (let i = 0; i < 4; i++) {
    if (i === discarderIdx) continue;
    if (checkFourPairs([...room.hands[i], discardedCard])) {
      waitingWinners.push(i);
    }
  }
  if (waitingWinners.length === 0) return false;

  waitingWinners.sort((a, b) => ((a - discarderIdx + 4) % 4) - ((b - discarderIdx + 4) % 4));
  const targetWinner = waitingWinners[0];

  if (room.isHuman[targetWinner]) {
    room.pendingSteal = { playerIdx: targetWinner, card: discardedCard, discarderIdx };
    io.to(room.roomCode).emit('promptSteal', {
      playerIdx: targetWinner,
      card: discardedCard,
      name: room.playerNames[discarderIdx]
    });
    return true;
  }

  const effectiveDiff = room.isSolo ? room.botDifficulty : 'normal';
  if (effectiveDiff === 'easy' && Math.random() > 0.3) return false;

  const stolenCard = room.discardPile.pop();
  if (!stolenCard) return false;

  room.hands[targetWinner].push(stolenCard);
  autoSortHand(room.hands[targetWinner]);
  room.lastWinningMove = { seat: targetWinner, source: 'steal', card: stolenCard };
  room.actionLog = `${room.playerNames[targetWinner]} stole ${stolenCard.value}${stolenCard.suit} to win.`;
  io.to(room.roomCode).emit('cardSound', 'pickup');
  broadcastRoomState(room, { type: 'steal', actorSeat: targetWinner, card: stolenCard });
  declareWin(room, targetWinner, false);
  return true;
}

function dealCardsOneByOne(room, starterIdx, callback) {
  room.isDealing = true;
  let dealtCount = 0;
  let pIdx = starterIdx;

  const dealInterval = setInterval(() => {
    if (!rooms[room.roomCode] || room.sessionStopped || room.deck.length === 0 || dealtCount >= 29) {
      room.isDealing = false;
      clearInterval(dealInterval);
      room.timers = room.timers.filter(x => x !== dealInterval);
      callback();
      return;
    }

    const targetCount = pIdx === starterIdx ? 8 : 7;
    if (room.hands[pIdx].length < targetCount) {
      const dealtCard = room.deck.pop();
      if (dealtCard) {
        room.hands[pIdx].push(dealtCard);
        autoSortHand(room.hands[pIdx]);
        io.to(room.roomCode).emit('cardSound', 'pickup');
        broadcastRoomState(room, { type: 'deal', actorSeat: pIdx, card: null });
        dealtCount++;
      }
    }
    pIdx = (pIdx + 1) % 4;
  }, 160);
  room.timers.push(dealInterval);
}

function startRoundLogic(room) {
  if (!room || !room.gameEnded || room.sessionStopped || room.isDealing) return;

  clearRoomTimers(room);
  room.roundCount++;
  updateRoomRoster(room);
  io.to(room.roomCode).emit('cardSound', 'shuffle');

  room.deck = createDeck();
  room.hands = [[], [], [], []];
  room.discardPile = [];
  room.winner = null;
  room.winReason = '';
  room.lastWinningMove = null;
  room.gameEnded = false;
  room.revealStage = 0;
  room.pendingSteal = null;
  room.takeCooldown = [null, null, null, null];

  const starterIdx = room.lastWinnerIdx;
  room.turn = starterIdx;
  room.actionLog = `Round ${room.roundCount} · ${room.playerNames[starterIdx]} starts.`;
  room.status = `Turn: ${room.playerNames[starterIdx]}`;

  scheduleRoomTimeout(room, () => {
    dealCardsOneByOne(room, starterIdx, () => {
      if (room.sessionStopped || room.gameEnded) return;
      if (checkFourPairs(room.hands[starterIdx]) && !room.isHuman[starterIdx]) {
        declareWin(room, starterIdx, true);
        return;
      }
      room.actionLog = `${room.playerNames[starterIdx]} starts with 8 cards.`;
      room.status = `Turn: ${room.playerNames[starterIdx]}`;
      broadcastRoomState(room, { type: 'deal_done', actorSeat: starterIdx });
      if (!room.isHuman[starterIdx]) {
        runBotTurn(room, true);
      }
    });
  }, 450);
}

function processTurn(room) {
  if (!room || room.gameEnded || room.sessionStopped) return;
  const currentTurnSeat = room.turn;
  room.takeCooldown[currentTurnSeat] = null;
  room.status = `Turn: ${room.playerNames[currentTurnSeat]}`;
  broadcastRoomState(room);

  if (!room.isHuman[currentTurnSeat]) {
    runBotTurn(room, false);
  }
}

function runBotTurn(room, isInitialDiscard = false) {
  if (!room || room.gameEnded || room.sessionStopped) return;

  const currentBot = room.turn;
  const botHand = room.hands[currentBot];
  if (!botHand || botHand.length === 0) return;

  const effectiveDiff = room.isSolo ? room.botDifficulty : 'normal';
  const drawDelay = effectiveDiff === 'hard' ? 650 : 950;
  const discardDelay = effectiveDiff === 'hard' ? 650 : 950;
  const nextTurnDelay = effectiveDiff === 'hard' ? 500 : 750;

  scheduleRoomTimeout(room, () => {
    if (room.gameEnded || room.sessionStopped || room.turn !== currentBot) return;

    let tookDiscard = false;

    if (!isInitialDiscard && botHand.length === 7) {
      if (room.discardPile.length > 0) {
        const topDiscard = room.discardPile[room.discardPile.length - 1];
        if (topDiscard) {
          const cardCountInHand = botHand.filter(c => c && c.value === topDiscard.value).length;
          const completesWin = checkFourPairs([...botHand, topDiscard]);
          const willTake = effectiveDiff === 'easy' ? Math.random() < 0.5 : true;

          if (willTake && (cardCountInHand === 1 || completesWin)) {
            const c = room.discardPile.pop();
            if (c) {
              botHand.push(c);
              autoSortHand(botHand);
              tookDiscard = true;
              room.lastWinningMove = { seat: currentBot, source: 'take', card: c };
              room.actionLog = `${room.playerNames[currentBot]} took ${c.value}${c.suit} from discard.`;
              io.to(room.roomCode).emit('cardSound', 'pickup');
              broadcastRoomState(room, { type: 'take', actorSeat: currentBot, card: c });

              if (checkFourPairs(botHand)) {
                scheduleRoomTimeout(room, () => declareWin(room, currentBot, false), 450);
                return;
              }
            }
          }
        }
      }

      if (!tookDiscard) {
        if (room.deck.length === 0) {
          endGameNoWinner(room);
          return;
        }
        const drawnCard = room.deck.pop();
        if (drawnCard) {
          botHand.push(drawnCard);
          autoSortHand(botHand);
          room.lastWinningMove = { seat: currentBot, source: 'draw', card: drawnCard };
          room.actionLog = `${room.playerNames[currentBot]} drew from deck.`;
          io.to(room.roomCode).emit('cardSound', 'pickup');
          broadcastRoomState(room, { type: 'draw', actorSeat: currentBot, card: drawnCard });
        }
      }

      if (checkFourPairs(botHand)) {
        scheduleRoomTimeout(room, () => declareWin(room, currentBot, false), 450);
        return;
      }
    }

    scheduleRoomTimeout(room, () => {
      if (room.gameEnded || room.sessionStopped || room.turn !== currentBot || botHand.length === 0) return;

      let cardToDiscard = botHand[0];
      const rankCounts = {};
      for (const c of botHand) {
        if (c) rankCounts[c.value] = (rankCounts[c.value] || 0) + 1;
      }

      if (effectiveDiff === 'easy') {
        cardToDiscard = botHand[Math.floor(Math.random() * botHand.length)];
      } else if (effectiveDiff === 'hard') {
        const singletons = botHand.filter(c => c && rankCounts[c.value] === 1);
        if (singletons.length > 0) {
          singletons.sort((a, b) => {
            let scoreA = (!a.isRed ? 10 : 0) + (10 - a.points);
            let scoreB = (!b.isRed ? 10 : 0) + (10 - b.points);
            if (a.isRed && a.value === '10') scoreA -= 25;
            if (b.isRed && b.value === '10') scoreB -= 25;
            return scoreB - scoreA;
          });
          cardToDiscard = singletons[0];
        } else {
          const triplets = botHand.filter(c => c && rankCounts[c.value] === 3);
          cardToDiscard = triplets[0] || botHand[0];
        }
      } else {
        const triplets = botHand.filter(c => c && rankCounts[c.value] === 3);
        const singletons = botHand.filter(c => c && rankCounts[c.value] === 1);
        if (triplets.length > 0) cardToDiscard = triplets[0];
        else if (singletons.length > 0) {
          singletons.sort((a, b) => a.points - b.points);
          cardToDiscard = singletons[0];
        }
      }

      const discardIndex = botHand.findIndex(c => c && c.id === cardToDiscard.id);
      const card = botHand.splice(discardIndex === -1 ? 0 : discardIndex, 1)[0];
      if (!card) return;

      room.discardPile.push(card);
      autoSortHand(botHand);
      room.actionLog = `${room.playerNames[currentBot]} discarded ${card.value}${card.suit}.`;
      io.to(room.roomCode).emit('cardSound', 'flip');

      const intercepted = checkForOutOfTurnInterception(room, currentBot, card);
      if (!intercepted) {
        room.turn = (room.turn + 1) % 4;
        broadcastRoomState(room, { type: 'discard', actorSeat: currentBot, card });
        scheduleRoomTimeout(room, () => processTurn(room), nextTurnDelay);
      }
    }, discardDelay);
  }, drawDelay);
}

function declareWin(room, playerIdx, isInstantWin) {
  clearRoomTimers(room);
  room.winner = playerIdx;
  room.gameEnded = true;
  room.lastWinnerIdx = playerIdx;
  room.winReason = formatWinStory(room, playerIdx, isInstantWin);

  const winningHand = [...(room.hands[playerIdx] || [])];
  const allHands = room.hands.map(h => [...(h || [])]);
  const totalPoints = calculatePayout(winningHand, isInstantWin);
  const scale = room.roomTier / 10.0;
  const perPlayerCost = (totalPoints * 0.10) * scale;
  const totalWinnings = perPlayerCost * 3;

  const netChanges = [0, 0, 0, 0];
  const roundPayments = [];

  for (let i = 0; i < 4; i++) {
    if (i === playerIdx) {
      room.balances[i] += totalWinnings;
      netChanges[i] = totalWinnings;
    } else {
      room.balances[i] -= perPlayerCost;
      netChanges[i] = -perPlayerCost;
      roundPayments.push({ from: room.playerNames[i], to: room.playerNames[playerIdx], amount: perPlayerCost });
    }
    const pObj = room.players.find(p => p.seat === i);
    if (pObj) {
      pObj.balance = room.balances[i];
      updatePlayerScore(pObj.name, pObj.balance);
    }
  }

  room.roundHistory.push({
    roundNumber: room.roundCount,
    winnerName: room.playerNames[playerIdx],
    winReason: room.winReason,
    points: totalPoints,
    perPlayerCost,
    totalWinnings,
    payments: roundPayments,
    netChanges: [...netChanges],
    playerNames: [...room.playerNames]
  });

  room.status = `${room.playerNames[playerIdx]} wins Round ${room.roundCount} (+$${totalWinnings.toFixed(2)})`;
  room.revealStage = 1;
  broadcastRoomState(room, { type: 'win', actorSeat: playerIdx });

  io.to(room.roomCode).emit('showWinnerAnnouncement', {
    winnerIdx: playerIdx,
    winnerName: room.playerNames[playerIdx],
    winReason: room.winReason,
    winnings: totalWinnings,
    winningHand,
    allHands,
    playerNames: [...room.playerNames]
  });

  scheduleRoomTimeout(room, () => {
    io.to(room.roomCode).emit('roundResultBreakdown', {
      winnerIdx: playerIdx,
      winnerName: room.playerNames[playerIdx],
      winReason: room.winReason,
      points: totalPoints,
      perPlayerCost,
      totalWinnings,
      playerNames: [...room.playerNames],
      netChanges,
      balances: [...room.balances],
      winningHand,
      allHands
    });
    room.revealStage = 2;
    broadcastRoomState(room);
  }, 2400);
}

function endGameNoWinner(room) {
  clearRoomTimers(room);
  room.gameEnded = true;
  room.revealStage = 2;
  room.winReason = 'Deck ran out before anyone completed 4 pairs.';
  room.actionLog = 'Deck empty.';
  room.status = 'No winner this round.';
  broadcastRoomState(room);
}

io.on('connection', (socket) => {
  let currentRoom = null;
  let playerObj = { id: socket.id, name: 'Guest', seat: -1, balance: 100.0 };

  socket.emit('getRoomList');
  broadcastRoomList();

  socket.on('getLeaderboard', () => socket.emit('leaderboardData', getTopLeaderboard()));
  socket.on('syncPing', () => { if (currentRoom) broadcastRoomState(currentRoom); });

  socket.on('sendReaction', (msg) => {
    if (!currentRoom) return;
    io.to(currentRoom.roomCode).emit('receiveReaction', { seat: playerObj.seat, senderName: playerObj.name, text: msg });
  });

  socket.on('sendChatMessage', (msg) => {
    if (!currentRoom || !msg || !msg.trim()) return;
    io.to(currentRoom.roomCode).emit('receiveChatMessage', { senderName: playerObj.name, text: msg.trim().substring(0, 80) });
  });

  socket.on('joinRoom', ({ name, roomCode, isSolo, currentBalance }) => {
    const finalCode = isSolo ? `SOLO_${socket.id.substring(0, 5)}` : (roomCode ? roomCode.trim().toUpperCase() : 'KUA88');
    currentRoom = getOrCreateRoom(finalCode, isSolo);
    playerObj.name = (name || 'Player 1').trim();
    playerObj.balance = (currentBalance !== undefined && parseFloat(currentBalance) > 0) ? parseFloat(currentBalance) : 100.0;

    const occupiedSeats = currentRoom.players.map(p => p.seat);
    let assignedSeat = 0;
    for (let s = 0; s < 4; s++) {
      if (!occupiedSeats.includes(s)) { assignedSeat = s; break; }
    }
    playerObj.seat = assignedSeat;
    currentRoom.balances[assignedSeat] = playerObj.balance;
    if (currentRoom.players.length === 0) currentRoom.hostId = socket.id;

    socket.join(finalCode);
    currentRoom.players.push(playerObj);
    updateRoomRoster(currentRoom);

    socket.emit('joinedRoomSuccess', { roomCode: finalCode, seat: playerObj.seat, isHost: currentRoom.hostId === socket.id });
    if (isSolo) scheduleRoomTimeout(currentRoom, () => startRoundLogic(currentRoom), 500);
  });

  socket.on('setRoomTier', (tierAmount) => {
    if (!currentRoom) return;
    currentRoom.roomTier = parseFloat(tierAmount);
    updateRoomRoster(currentRoom);
  });

  socket.on('setBotDifficulty', (diff) => {
    if (!currentRoom) return;
    currentRoom.botDifficulty = (currentRoom.isSolo && ['easy', 'normal', 'hard'].includes(diff)) ? diff : 'normal';
    broadcastRoomState(currentRoom);
  });

  socket.on('getLedgerHistory', () => {
    if (!currentRoom) return;
    socket.emit('ledgerHistoryData', calculateSettlements(currentRoom));
  });

  socket.on('stopGame', () => {
    if (!currentRoom || socket.id !== currentRoom.hostId) return;
    clearRoomTimers(currentRoom);
    currentRoom.sessionStopped = true;
    currentRoom.gameEnded = true;
    currentRoom.status = 'Session ended. Final ledger settled.';
    currentRoom.actionLog = 'Session stopped by host.';
    const data = calculateSettlements(currentRoom);
    io.to(currentRoom.roomCode).emit('gameSessionStopped', data);
    broadcastRoomState(currentRoom);
  });

  socket.on('startGame', () => {
    if (currentRoom && socket.id === currentRoom.hostId && !currentRoom.sessionStopped) {
      startRoundLogic(currentRoom);
    }
  });

  socket.on('claimWin', () => {
    if (!currentRoom || currentRoom.gameEnded) return;
    if (checkFourPairs(currentRoom.hands[playerObj.seat])) {
      declareWin(currentRoom, playerObj.seat, false);
    }
  });

  socket.on('respondSteal', (acceptSteal) => {
    if (!currentRoom || !currentRoom.pendingSteal) return;
    const stealData = currentRoom.pendingSteal;
    currentRoom.pendingSteal = null;

    if (acceptSteal) {
      const stolenCard = currentRoom.discardPile.pop();
      if (stolenCard) {
        currentRoom.hands[stealData.playerIdx].push(stolenCard);
        autoSortHand(currentRoom.hands[stealData.playerIdx]);
        currentRoom.lastWinningMove = { seat: stealData.playerIdx, source: 'steal', card: stolenCard };
        currentRoom.actionLog = `${currentRoom.playerNames[stealData.playerIdx]} stole ${stolenCard.value}${stolenCard.suit} to win.`;
        io.to(currentRoom.roomCode).emit('cardSound', 'pickup');
        broadcastRoomState(currentRoom, { type: 'steal', actorSeat: stealData.playerIdx, card: stolenCard });
        declareWin(currentRoom, stealData.playerIdx, false);
      }
    } else {
      currentRoom.turn = (stealData.discarderIdx + 1) % 4;
      processTurn(currentRoom);
    }
  });

  socket.on('playerDraw', () => {
    if (!currentRoom) return;
    const pSeat = playerObj.seat;
    if (pSeat !== currentRoom.turn || currentRoom.hands[pSeat].length !== 7 || currentRoom.gameEnded || currentRoom.isDealing) return;

    if (currentRoom.deck.length === 0) {
      endGameNoWinner(currentRoom);
      return;
    }
    const c = currentRoom.deck.pop();
    if (!c) return;
    currentRoom.hands[pSeat].push(c);
    autoSortHand(currentRoom.hands[pSeat]);
    currentRoom.takeCooldown[pSeat] = null;
    currentRoom.lastWinningMove = { seat: pSeat, source: 'draw', card: c };
    currentRoom.actionLog = `${playerObj.name} drew from deck.`;
    io.to(currentRoom.roomCode).emit('cardSound', 'pickup');
    broadcastRoomState(currentRoom, { type: 'draw', actorSeat: pSeat, card: c });
  });

  socket.on('playerTakeDiscard', () => {
    if (!currentRoom) return;
    const pSeat = playerObj.seat;
    if (pSeat !== currentRoom.turn || currentRoom.hands[pSeat].length !== 7 || currentRoom.discardPile.length === 0 || currentRoom.gameEnded || currentRoom.isDealing) return;

    const c = currentRoom.discardPile.pop();
    if (!c) return;
    currentRoom.hands[pSeat].push(c);
    autoSortHand(currentRoom.hands[pSeat]);
    currentRoom.takeCooldown[pSeat] = c.value;
    currentRoom.lastWinningMove = { seat: pSeat, source: 'take', card: c };
    currentRoom.actionLog = `${playerObj.name} took ${c.value}${c.suit} from discard.`;
    io.to(currentRoom.roomCode).emit('cardSound', 'pickup');
    broadcastRoomState(currentRoom, { type: 'take', actorSeat: pSeat, card: c });
  });

  socket.on('discardCard', (cardIndex) => {
    if (!currentRoom) return;
    const pSeat = playerObj.seat;
    if (pSeat !== currentRoom.turn || currentRoom.hands[pSeat].length !== 8 || currentRoom.gameEnded || currentRoom.isDealing) return;

    const cardToDiscard = currentRoom.hands[pSeat][cardIndex];
    if (!cardToDiscard) return;

    if (currentRoom.isHuman[pSeat] && currentRoom.takeCooldown[pSeat] === cardToDiscard.value) {
      socket.emit('privateRuleAlert', `Cooldown Rule: You cannot discard rank ${cardToDiscard.value} on the same turn you took it.`);
      return;
    }

    const card = currentRoom.hands[pSeat].splice(cardIndex, 1)[0];
    if (!card) return;

    currentRoom.discardPile.push(card);
    autoSortHand(currentRoom.hands[pSeat]);
    currentRoom.actionLog = `${playerObj.name} discarded ${card.value}${card.suit}.`;
    io.to(currentRoom.roomCode).emit('cardSound', 'flip');

    const intercepted = checkForOutOfTurnInterception(currentRoom, pSeat, card);
    if (!intercepted) {
      currentRoom.turn = (currentRoom.turn + 1) % 4;
      broadcastRoomState(currentRoom, { type: 'discard', actorSeat: pSeat, card });
      scheduleRoomTimeout(currentRoom, () => processTurn(currentRoom), 650);
    }
  });

  function handleLeaveOrDisconnect() {
    if (!currentRoom) return;
    const leavingSeat = playerObj.seat;
    const room = currentRoom;
    room.players = room.players.filter(p => p.id !== socket.id);

    if (room.hostId === socket.id && room.players.length > 0) {
      room.hostId = room.players[0].id;
      io.to(room.players[0].id).emit('hostPromoted');
    }

    if (room.players.length === 0) {
      clearRoomTimers(room);
      delete rooms[room.roomCode];
    } else {
      room.actionLog = `${playerObj.name} left the room.`;
      updateRoomRoster(room);
      if (!room.gameEnded && room.turn === leavingSeat) {
        processTurn(room);
      }
    }
    broadcastRoomList();
    socket.leave(room.roomCode);
    currentRoom = null;
  }

  socket.on('leaveRoom', handleLeaveOrDisconnect);
  socket.on('disconnect', handleLeaveOrDisconnect);
});

const PORT = process.env.PORT || 3000;
http.listen(PORT, () => {
  console.log(`Kua Merah server running on port ${PORT}`);
});
