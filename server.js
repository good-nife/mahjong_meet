require('dotenv').config();
const express = require('express');
const http    = require('http');
const { Server } = require('socket.io');
const path    = require('path');
const { v4: uuidv4 } = require('uuid');

const app    = express();
const server = http.createServer(app);
const io     = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));
app.get('/game/:gameId', (_req, res) =>
  res.sendFile(path.join(__dirname, 'public', 'index.html')));

// ─── Daily.co ────────────────────────────────────────────────────────────────
const DAILY_API_KEY = process.env.DAILY_API_KEY;
async function createDailyRoom(gameId) {
  if (!DAILY_API_KEY) { console.warn('No DAILY_API_KEY — skipping video.'); return null; }
  const res = await fetch('https://api.daily.co/v1/rooms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${DAILY_API_KEY}` },
    body: JSON.stringify({ name: `mahjong-${gameId}`,
      properties: { exp: Math.floor(Date.now()/1000) + 60*60*8, enable_chat: false } }),
  });
  const data = await res.json();
  if (!res.ok) { console.error('Daily error:', data); return null; }
  return data.url;
}

// ─── State ───────────────────────────────────────────────────────────────────
const games   = new Map();
const sockets = new Map();

// ─── Tile definitions ─────────────────────────────────────────────────────────
const FLOWER_IDS = [
  'flower_plum','flower_orchid','flower_chrysanthemum','flower_bamboo',
  'season_spring','season_summer','season_autumn','season_winter',
];

function buildWall() {
  const tiles = [];
  for (const suit of ['man','pin','sou'])
    for (let v = 1; v <= 9; v++)
      for (let c = 0; c < 4; c++)
        tiles.push({ suit, value: v, id: `${suit}${v}_${c}` });
  for (const w of ['East','South','West','North'])
    for (let c = 0; c < 4; c++)
      tiles.push({ suit: 'wind', value: w, id: `wind${w}_${c}` });
  for (const d of ['Haku','Hatsu','Chun'])
    for (let c = 0; c < 4; c++)
      tiles.push({ suit: 'dragon', value: d, id: `dragon${d}_${c}` });
  // Flowers & seasons (1 of each)
  for (const fid of FLOWER_IDS)
    tiles.push({ suit: 'flower', value: fid, id: fid });
  return shuffle(tiles);
}

function isFlower(tile) { return tile.suit === 'flower'; }

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length-1; i > 0; i--) {
    const j = Math.floor(Math.random()*(i+1));
    [a[i],a[j]] = [a[j],a[i]];
  }
  return a;
}

const SUIT_ORDER   = { man:0, pin:1, sou:2, wind:3, dragon:4 };
const WIND_ORDER   = { East:0, South:1, West:2, North:3 };
const DRAGON_ORDER = { Haku:0, Hatsu:1, Chun:2 };

function sortHand(hand) {
  return [...hand].sort((a,b) => {
    const sd = SUIT_ORDER[a.suit] - SUIT_ORDER[b.suit];
    if (sd !== 0) return sd;
    const av = typeof a.value==='number' ? a.value : (WIND_ORDER[a.value]??DRAGON_ORDER[a.value]??0);
    const bv = typeof b.value==='number' ? b.value : (WIND_ORDER[b.value]??DRAGON_ORDER[b.value]??0);
    return av - bv;
  });
}

function nextTile(tile) {
  if (['man','pin','sou'].includes(tile.suit))
    return { suit: tile.suit, value: (tile.value % 9) + 1 };
  if (tile.suit === 'wind') {
    const winds = ['East','South','West','North'];
    return { suit: 'wind', value: winds[(winds.indexOf(tile.value)+1)%4] };
  }
  if (tile.suit === 'dragon') {
    const dragons = ['Haku','Hatsu','Chun'];
    return { suit: 'dragon', value: dragons[(dragons.indexOf(tile.value)+1)%3] };
  }
  return tile;
}

// ─── Claim helpers ────────────────────────────────────────────────────────────
function canPong(hand, tile) {
  return hand.filter(t => t.suit===tile.suit && t.value===tile.value).length >= 2;
}
function canGongDiscard(hand, tile) {
  return hand.filter(t => t.suit===tile.suit && t.value===tile.value).length >= 3;
}
function canAnkan(hand) {
  // returns array of tile values the player can self-gong from hand (4 of a kind)
  const counts = {};
  for (const t of hand) {
    const key = `${t.suit}:${t.value}`;
    counts[key] = (counts[key]||0) + 1;
  }
  return Object.entries(counts).filter(([,c])=>c>=4).map(([k])=>k);
}
function canShouminkan(hand, melds) {
  // Can add a drawn tile to an existing pong meld
  const pongKeys = melds.filter(m=>m.type==='pong').map(m=>`${m.tiles[0].suit}:${m.tiles[0].value}`);
  return hand.filter(t => pongKeys.includes(`${t.suit}:${t.value}`));
}
function chiOptions(hand, tile) {
  if (!['man','pin','sou'].includes(tile.suit)) return [];
  const v = tile.value, suit = tile.suit;
  const options = [];
  for (const [a,b] of [[v-2,v-1],[v-1,v+1],[v+1,v+2]]) {
    if (a<1||b<1||a>9||b>9) continue;
    const tA = hand.find(t=>t.suit===suit&&t.value===a);
    const tB = hand.find(t=>t.suit===suit&&t.value===b);
    if (tA&&tB) options.push([tA,tB]);
  }
  return options;
}

// ─── Scoring ──────────────────────────────────────────────────────────────────
const BASE_POINTS    = 1000;
const WIN_BASE       = 10;
const SELF_DRAW_BONUS= 5;
const PONG_BONUS     = 2;
const GONG_BONUS     = 4;
const FLOWER_BONUS   = 1;
const CONCEALED_BONUS= 5;
const WILDCARD_BONUS = 3;

function scoreHand(seat, game, isSelfDraw) {
  let pts = WIN_BASE;
  if (isSelfDraw) pts += SELF_DRAW_BONUS;
  pts += seat.melds.filter(m=>m.type==='pong').length * PONG_BONUS;
  pts += seat.melds.filter(m=>m.type==='gong'||m.type==='ankan'||m.type==='shouminkan').length * GONG_BONUS;
  pts += seat.flowers.length * FLOWER_BONUS;
  // Concealed: no open melds
  if (seat.melds.filter(m=>m.type!=='ankan').length === 0) pts += CONCEALED_BONUS;
  // Wildcard in hand
  if (game.wildcard) {
    const wc = game.wildcard;
    if (seat.hand.some(t=>t.suit===wc.suit&&t.value===wc.value)) pts += WILDCARD_BONUS;
  }
  return pts;
}

function settleGame(game, winnerIdx, isSelfDraw, discarderIdx) {
  const winner = game.seats[winnerIdx];
  const pts = scoreHand(winner, game, isSelfDraw);
  const results = [];

  for (const seat of game.seats) {
    if (seat.index === winnerIdx) continue;
    const pays = (isSelfDraw || seat.index === discarderIdx) ? pts : 0;
    if (pays > 0) {
      seat.balance  -= pays;
      winner.balance += pays;
      results.push({ from: seat.name||'?', to: winner.name, amount: pays });
    }
  }
  return { points: pts, results };
}

// ─── Game factory ─────────────────────────────────────────────────────────────
function makeGame(creatorSocketId, creatorName) {
  const id    = uuidv4().slice(0,8);
  const winds = ['East','South','West','North'];
  const game  = {
    id, name: `${creatorName}'s game`,
    state: 'waiting',
    seats: winds.map((w,i) => ({
      index:i, socketId:i===0?creatorSocketId:null,
      name:i===0?creatorName:null, isComputer:false,
      hand:[], melds:[], flowers:[],
      seatWind:w, balance:BASE_POINTS,
    })),
    spectators:[], wall:buildWall(), discards:[],
    currentTurnIndex:0, roundWind:'East',
    dailyRoomUrl:null, gameOverMsg:null, wildcard:null,
    pendingDiscard:null,
    lastDiscarderIdx:null,
  };
  games.set(id, game);
  return game;
}

// ─── Seat helpers ─────────────────────────────────────────────────────────────
function seatedPlayer(game,sid)  { return game.seats.find(s=>s.socketId===sid); }
function isSpectator(game,sid)   { return game.spectators.some(s=>s.socketId===sid); }
function playerInGame(game,sid)  { return seatedPlayer(game,sid)||isSpectator(game,sid); }
function freeSeat(game)          { return game.seats.find(s=>!s.socketId&&!s.isComputer); }

// ─── Draw with flower handling ────────────────────────────────────────────────
// Returns the actual non-flower tile drawn (after pulling any flowers).
// Flowers are set aside automatically and a replacement is drawn.
function drawWithFlowers(game, seatIndex) {
  const seat = game.seats[seatIndex];
  let tile = game.wall.pop();
  if (!tile) return null;
  while (isFlower(tile)) {
    seat.flowers.push(tile);
    io.to(game.id).emit('chat', { msg: `${seat.name} drew a flower: ${tile.value}` });
    tile = game.wall.pop();
    if (!tile) return null;
  }
  seat.hand.push(tile);
  return tile;
}

function removeTile(hand, tileId) {
  const i = hand.findIndex(t=>t.id===tileId);
  if (i===-1) return false;
  hand.splice(i,1); return true;
}
function cpuChoose(hand) { return hand[0]; }

// ─── Broadcast ───────────────────────────────────────────────────────────────
function publicGameState(game) {
  return {
    id:game.id, name:game.name, state:game.state,
    gameOverMsg:game.gameOverMsg, roundWind:game.roundWind,
    wallCount:game.wall.length, discards:game.discards,
    currentTurnIndex:game.currentTurnIndex,
    dailyRoomUrl:game.dailyRoomUrl, wildcard:game.wildcard,
    pendingDiscard:game.pendingDiscard,
    seats:game.seats.map(s=>({
      index:s.index, name:s.name, socketId:s.socketId,
      isComputer:s.isComputer, seatWind:s.seatWind,
      handCount:s.hand.length, melds:s.melds,
      flowers:s.flowers, balance:s.balance,
    })),
    spectators:game.spectators.map(s=>({name:s.name})),
  };
}

function broadcastGame(game) {
  const base = publicGameState(game);
  for (const seat of game.seats) {
    if (!seat.socketId||seat.isComputer) continue;
    let canPongNow=false, chiOpts=[], canGongNow=false,
        ankanOpts=[], shouminkanTiles=[];
    if (game.state==='claiming'&&game.pendingDiscard) {
      const pd=game.pendingDiscard;
      if (seat.index!==pd.seatIndex) {
        canPongNow = canPong(seat.hand,pd.tile);
        canGongNow = canGongDiscard(seat.hand,pd.tile);
        const nextIdx=(pd.seatIndex+1)%4;
        if (seat.index===nextIdx) chiOpts=chiOptions(seat.hand,pd.tile);
      }
    }
    if (game.state==='playing'&&seat.index===game.currentTurnIndex) {
      ankanOpts      = canAnkan(seat.hand);
      shouminkanTiles= canShouminkan(seat.hand,seat.melds);
    }
    io.to(seat.socketId).emit('game_update',{
      ...base, myHand:seat.hand, mySeatIndex:seat.index,
      canPong:canPongNow, chiOptions:chiOpts,
      canGong:canGongNow, ankanOptions:ankanOpts,
      shouminkanTiles:shouminkanTiles,
    });
  }
  for (const sp of game.spectators) {
    io.to(sp.socketId).emit('game_update',{
      ...base, myHand:null, mySeatIndex:null,
      canPong:false, chiOptions:[], canGong:false,
      ankanOptions:[], shouminkanTiles:[],
    });
  }
}

function broadcastGameList() {
  io.emit('game_list',[...games.values()].map(g=>({
    id:g.id, name:g.name, state:g.state,
    seatedCount:g.seats.filter(s=>s.socketId||s.isComputer).length,
    spectatorCount:g.spectators.length,
  })));
}

// ─── Turn engine ──────────────────────────────────────────────────────────────
function advanceTurn(game) {
  game.pendingDiscard=null;
  let next=(game.currentTurnIndex+1)%4, attempts=0;
  while (!game.seats[next].socketId&&!game.seats[next].isComputer) {
    next=(next+1)%4;
    if (++attempts>=4) { io.to(game.id).emit('game_paused',{reason:'No seated players.'}); return; }
  }
  game.currentTurnIndex=next;
  const drawn=drawWithFlowers(game,next);
  if (drawn===null) {
    game.state='finished'; game.gameOverMsg={reason:'draw',winner:null};
    broadcastGame(game); io.to(game.id).emit('game_over',game.gameOverMsg);
    broadcastGameList(); return;
  }
  game.seats[next].hand=sortHand(game.seats[next].hand);
  game.state='playing'; broadcastGame(game);
  if (game.seats[next].isComputer) setTimeout(()=>cpuTurn(game,next),1200);
}

function cpuTurn(game,si) {
  if (game.state!=='playing') return;
  const seat=game.seats[si];
  const tile=cpuChoose(seat.hand);
  if (tile) performDiscard(game,seat,tile.id);
}

// After a gong, draw a supplement tile (same wall)
function drawSupplementTile(game, seatIndex) {
  const drawn = drawWithFlowers(game, seatIndex);
  if (drawn===null) {
    game.state='finished'; game.gameOverMsg={reason:'draw',winner:null};
    broadcastGame(game); io.to(game.id).emit('game_over',game.gameOverMsg);
    broadcastGameList(); return false;
  }
  game.seats[seatIndex].hand = sortHand(game.seats[seatIndex].hand);
  game.state='playing'; broadcastGame(game);
  if (game.seats[seatIndex].isComputer)
    setTimeout(()=>cpuTurn(game,seatIndex),1200);
  return true;
}

function performDiscard(game, seat, tileId) {
  const tile=seat.hand.find(t=>t.id===tileId);
  if (!tile) return false;
  removeTile(seat.hand,tileId);
  game.pendingDiscard={tile, seatIndex:seat.index};
  game.lastDiscarderIdx=seat.index;
  game.discards.push({...tile, discardedBy:seat.name});
  game.state='claiming';
  io.to(game.id).emit('tile_discarded',{seatIndex:seat.index,playerName:seat.name,tile});
  broadcastGame(game);
  setTimeout(()=>{
    if (game.state!=='claiming') return;
    const nextIdx=(seat.index+1)%4;
    if (game.seats[nextIdx].isComputer) advanceTurn(game);
  },800);
  return true;
}

function handleVacatedSeat(game, seatIndex) {
  if (game.state!=='playing'&&game.state!=='claiming') return;
  if (game.currentTurnIndex!==seatIndex) return;
  const seat=game.seats[seatIndex];
  if (seat.hand.length>0) {
    const tile=seat.hand[Math.floor(Math.random()*seat.hand.length)];
    removeTile(seat.hand,tile.id);
    game.discards.push({...tile,discardedBy:`${seat.name||'?'} (left)`});
    io.to(game.id).emit('tile_discarded',{seatIndex,playerName:seat.name,tile});
  }
  game.pendingDiscard=null; game.state='playing';
  advanceTurn(game);
}

// ─── Socket.IO ────────────────────────────────────────────────────────────────
io.on('connection', socket=>{
  console.log('connect',socket.id);

  socket.on('identify',({name})=>{
    sockets.set(socket.id,{name,gameId:null});
    socket.emit('game_list',[...games.values()].map(g=>({
      id:g.id,name:g.name,state:g.state,
      seatedCount:g.seats.filter(s=>s.socketId||s.isComputer).length,
      spectatorCount:g.spectators.length,
    })));
  });

  socket.on('create_game',async({name:gameName})=>{
    const info=sockets.get(socket.id); if (!info) return;
    const game=makeGame(socket.id,info.name);
    if (gameName) game.name=gameName;
    info.gameId=game.id; socket.join(game.id);
    socket.emit('joined_game',{gameId:game.id,mySeatIndex:0});
    broadcastGame(game); broadcastGameList();
    const url=await createDailyRoom(game.id);
    if (url) { game.dailyRoomUrl=url; broadcastGame(game); }
  });

  socket.on('join_game',({gameId})=>{
    const info=sockets.get(socket.id), game=games.get(gameId);
    if (!info||!game) { socket.emit('error',{message:'Game not found.'}); return; }
    if (playerInGame(game,socket.id)) { socket.emit('error',{message:'Already in this game.'}); return; }
    game.spectators.push({socketId:socket.id,name:info.name});
    info.gameId=game.id; socket.join(game.id);
    socket.emit('joined_game',{gameId:game.id,mySeatIndex:null});
    if (game.gameOverMsg) socket.emit('game_over',game.gameOverMsg);
    broadcastGame(game); broadcastGameList();
  });

  socket.on('sit',({gameId,seatIndex})=>{
    const info=sockets.get(socket.id), game=games.get(gameId);
    if (!info||!game) return;
    const seat=game.seats[seatIndex]; if (!seat) return;
    if (seat.socketId||seat.isComputer) { socket.emit('error',{message:'Seat is taken.'}); return; }
    if (!isSpectator(game,socket.id)) { socket.emit('error',{message:'Join the game first.'}); return; }
    if (game.state==='finished') { socket.emit('error',{message:'Game is over.'}); return; }
    game.spectators=game.spectators.filter(s=>s.socketId!==socket.id);
    seat.socketId=socket.id; seat.name=info.name;
    socket.emit('sat_down',{seatIndex});
    io.to(game.id).emit('chat',{msg:`${info.name} sat at seat ${seatIndex+1}.`});
    broadcastGame(game); broadcastGameList();
  });

  socket.on('stand_up',({gameId})=>{
    const info=sockets.get(socket.id), game=games.get(gameId);
    if (!info||!game) return;
    const seat=seatedPlayer(game,socket.id); if (!seat) return;
    const si=seat.index; seat.socketId=null; seat.name=null;
    game.spectators.push({socketId:socket.id,name:info.name});
    socket.emit('stood_up');
    io.to(game.id).emit('chat',{msg:`${info.name} stood up from seat ${si+1}.`});
    handleVacatedSeat(game,si); broadcastGame(game); broadcastGameList();
  });

  socket.on('add_cpu',({gameId})=>{
    const game=games.get(gameId);
    if (!game||game.state!=='waiting') return;
    const seat=freeSeat(game);
    if (!seat) { socket.emit('error',{message:'No free seats.'}); return; }
    seat.isComputer=true; seat.name=`CPU ${seat.index+1}`;
    broadcastGame(game); broadcastGameList();
  });

  socket.on('remove_cpu',({gameId,seatIndex})=>{
    const game=games.get(gameId);
    if (!game||game.state!=='waiting') return;
    const seat=game.seats[seatIndex];
    if (!seat||!seat.isComputer) return;
    seat.isComputer=false; seat.name=null;
    broadcastGame(game); broadcastGameList();
  });

  socket.on('start_game',({gameId})=>{
    const game=games.get(gameId); if (!game) return;
    if (!seatedPlayer(game,socket.id)) { socket.emit('error',{message:'Only seated players can start.'}); return; }
    const empty=game.seats.filter(s=>!s.socketId&&!s.isComputer);
    if (empty.length>0) { socket.emit('error',{message:`${empty.length} seat(s) still empty.`}); return; }
    game.state='playing'; game.wildcard=nextTile(game.wall[0]);
    // Deal 13 tiles each, handling flowers
    for (let i=0;i<13;i++)
      for (const seat of game.seats) {
        let tile=game.wall.pop();
        while (tile&&isFlower(tile)) { seat.flowers.push(tile); tile=game.wall.pop(); }
        if (tile) seat.hand.push(tile);
      }
    for (const seat of game.seats) seat.hand=sortHand(seat.hand);
    drawWithFlowers(game,0);
    game.seats[0].hand=sortHand(game.seats[0].hand);
    broadcastGame(game); broadcastGameList();
    if (game.seats[0].isComputer) setTimeout(()=>cpuTurn(game,0),1200);
  });

  socket.on('reorder_hand',({gameId,tileIds})=>{
    const game=games.get(gameId); if (!game) return;
    const seat=seatedPlayer(game,socket.id); if (!seat) return;
    const byId=Object.fromEntries(seat.hand.map(t=>[t.id,t]));
    const reordered=tileIds.map(id=>byId[id]).filter(Boolean);
    const rest=seat.hand.filter(t=>!tileIds.includes(t.id));
    seat.hand=[...reordered,...rest];
    socket.emit('game_update',{...publicGameState(game),myHand:seat.hand,mySeatIndex:seat.index,
      canPong:false,chiOptions:[],canGong:false,ankanOptions:[],shouminkanTiles:[]});
  });

  socket.on('discard_tile',({gameId,tileId})=>{
    const game=games.get(gameId);
    if (!game||(game.state!=='playing'&&game.state!=='claiming')) return;
    const seat=seatedPlayer(game,socket.id); if (!seat) return;
    if (seat.index!==game.currentTurnIndex) { socket.emit('error',{message:"Not your turn."}); return; }
    if (!performDiscard(game,seat,tileId)) socket.emit('error',{message:'Tile not in hand.'});
  });

  socket.on('pong_tile',({gameId})=>{
    const game=games.get(gameId);
    if (!game||game.state!=='claiming'||!game.pendingDiscard) return;
    const seat=seatedPlayer(game,socket.id); if (!seat) return;
    const pd=game.pendingDiscard;
    if (seat.index===pd.seatIndex) { socket.emit('error',{message:"Can't pong your own discard."}); return; }
    if (!canPong(seat.hand,pd.tile)) { socket.emit('error',{message:"No pong available."}); return; }
    let removed=0;
    for (const t of [...seat.hand]) {
      if (t.suit===pd.tile.suit&&t.value===pd.tile.value&&removed<2) { removeTile(seat.hand,t.id); removed++; }
    }
    game.discards=game.discards.filter(d=>d.id!==pd.tile.id);
    seat.melds.push({type:'pong',tiles:[
      {suit:pd.tile.suit,value:pd.tile.value},
      {suit:pd.tile.suit,value:pd.tile.value},
      pd.tile,
    ]});
    game.pendingDiscard=null; game.currentTurnIndex=seat.index; game.state='playing';
    io.to(game.id).emit('chat',{msg:`${seat.name} ponged!`});
    broadcastGame(game);
  });

  socket.on('chi_tile',({gameId,tileAId,tileBId})=>{
    const game=games.get(gameId);
    if (!game||game.state!=='claiming'||!game.pendingDiscard) return;
    const seat=seatedPlayer(game,socket.id); if (!seat) return;
    const pd=game.pendingDiscard;
    const nextIdx=(pd.seatIndex+1)%4;
    if (seat.index!==nextIdx) { socket.emit('error',{message:"Only the next player can chi."}); return; }
    const tileA=seat.hand.find(t=>t.id===tileAId), tileB=seat.hand.find(t=>t.id===tileBId);
    if (!tileA||!tileB) { socket.emit('error',{message:"Tiles not in hand."}); return; }
    const opts=chiOptions(seat.hand,pd.tile);
    const valid=opts.some(([a,b])=>(a.id===tileAId&&b.id===tileBId)||(a.id===tileBId&&b.id===tileAId));
    if (!valid) { socket.emit('error',{message:"Invalid chi."}); return; }
    removeTile(seat.hand,tileAId); removeTile(seat.hand,tileBId);
    game.discards=game.discards.filter(d=>d.id!==pd.tile.id);
    seat.melds.push({type:'chi',tiles:[tileA,tileB,pd.tile].sort((a,b)=>a.value-b.value)});
    game.pendingDiscard=null; game.currentTurnIndex=seat.index; game.state='playing';
    io.to(game.id).emit('chat',{msg:`${seat.name} chi'd!`});
    broadcastGame(game);
  });

  // Daiminkan: claim discard for gong
  socket.on('gong_discard',({gameId})=>{
    const game=games.get(gameId);
    if (!game||game.state!=='claiming'||!game.pendingDiscard) return;
    const seat=seatedPlayer(game,socket.id); if (!seat) return;
    const pd=game.pendingDiscard;
    if (seat.index===pd.seatIndex) { socket.emit('error',{message:"Can't gong your own discard."}); return; }
    if (!canGongDiscard(seat.hand,pd.tile)) { socket.emit('error',{message:"No gong available."}); return; }
    let removed=0;
    for (const t of [...seat.hand]) {
      if (t.suit===pd.tile.suit&&t.value===pd.tile.value&&removed<3) { removeTile(seat.hand,t.id); removed++; }
    }
    game.discards=game.discards.filter(d=>d.id!==pd.tile.id);
    seat.melds.push({type:'gong',tiles:[
      {suit:pd.tile.suit,value:pd.tile.value},
      {suit:pd.tile.suit,value:pd.tile.value},
      {suit:pd.tile.suit,value:pd.tile.value},
      pd.tile,
    ]});
    game.pendingDiscard=null; game.currentTurnIndex=seat.index; game.state='playing';
    io.to(game.id).emit('chat',{msg:`${seat.name} gong'd!`});
    drawSupplementTile(game,seat.index);
  });

  // Ankan: self-gong from hand (4 of a kind)
  socket.on('ankan',({gameId,tileKey})=>{
    const game=games.get(gameId);
    if (!game||game.state!=='playing') return;
    const seat=seatedPlayer(game,socket.id); if (!seat) return;
    if (seat.index!==game.currentTurnIndex) { socket.emit('error',{message:"Not your turn."}); return; }
    const [suit,value]=tileKey.split(':');
    const val=isNaN(value)?value:parseInt(value);
    const matching=seat.hand.filter(t=>t.suit===suit&&t.value===val);
    if (matching.length<4) { socket.emit('error',{message:"Need 4 tiles for ankan."}); return; }
    for (const t of matching.slice(0,4)) removeTile(seat.hand,t.id);
    seat.melds.push({type:'ankan',tiles:matching.slice(0,4)});
    io.to(game.id).emit('chat',{msg:`${seat.name} concealed gong'd!`});
    drawSupplementTile(game,seat.index);
  });

  // Shouminkan: add drawn tile to existing pong
  socket.on('shouminkan',({gameId,tileId})=>{
    const game=games.get(gameId);
    if (!game||game.state!=='playing') return;
    const seat=seatedPlayer(game,socket.id); if (!seat) return;
    if (seat.index!==game.currentTurnIndex) { socket.emit('error',{message:"Not your turn."}); return; }
    const tile=seat.hand.find(t=>t.id===tileId);
    if (!tile) { socket.emit('error',{message:"Tile not in hand."}); return; }
    const meldIdx=seat.melds.findIndex(m=>m.type==='pong'&&m.tiles[0].suit===tile.suit&&m.tiles[0].value===tile.value);
    if (meldIdx===-1) { socket.emit('error',{message:"No matching pong to upgrade."}); return; }
    removeTile(seat.hand,tileId);
    seat.melds[meldIdx].type='shouminkan';
    seat.melds[meldIdx].tiles.push(tile);
    io.to(game.id).emit('chat',{msg:`${seat.name} added to gong!`});
    drawSupplementTile(game,seat.index);
  });

  socket.on('skip_claim',({gameId})=>{
    const game=games.get(gameId);
    if (!game||game.state!=='claiming'||!game.pendingDiscard) return;
    const seat=seatedPlayer(game,socket.id); if (!seat) return;
    const nextIdx=(game.pendingDiscard.seatIndex+1)%4;
    if (seat.index===nextIdx) advanceTurn(game);
  });

  socket.on('declare_win',({gameId})=>{
    const game=games.get(gameId);
    if (!game||(game.state!=='playing'&&game.state!=='claiming')) return;
    const seat=seatedPlayer(game,socket.id); if (!seat) return;
    const isSelfDraw = game.state==='playing'; // drew own winning tile
    const discarderIdx = game.lastDiscarderIdx;
    const settlement = settleGame(game,seat.index,isSelfDraw,discarderIdx);
    game.state='finished';
    game.gameOverMsg={reason:'win',winner:seat.name,isSelfDraw,settlement,
      balances:game.seats.map(s=>({name:s.name,balance:s.balance}))};
    broadcastGame(game);
    io.to(game.id).emit('game_over',game.gameOverMsg);
    broadcastGameList();
  });

  socket.on('leave_game',({gameId})=>{ leaveGame(socket,gameId); });

  socket.on('disconnect',()=>{
    const info=sockets.get(socket.id);
    if (info?.gameId) leaveGame(socket,info.gameId);
    sockets.delete(socket.id);
  });
});

function leaveGame(socket,gameId) {
  const game=games.get(gameId), info=sockets.get(socket.id);
  if (!game||!info) return;
  const seat=seatedPlayer(game,socket.id);
  if (seat) {
    const si=seat.index; seat.socketId=null; seat.name=null;
    io.to(gameId).emit('chat',{msg:`${info.name} left (balance: ${seat.balance}).`});
    handleVacatedSeat(game,si);
  } else {
    game.spectators=game.spectators.filter(s=>s.socketId!==socket.id);
  }
  socket.leave(gameId); info.gameId=null;
  broadcastGame(game); broadcastGameList();
}

const PORT=process.env.PORT||3000;
server.listen(PORT,()=>console.log(`Mahjong server: http://localhost:${PORT}`));