"use strict";

/**
 * In-process lobby for the self-hosted backend.
 *
 * One Node process owns every socket, so a plain module-level `Map` is a valid
 * home for rooms — unlike a serverless function, where each instance would get
 * its own copy. Nothing is persisted: when the process restarts, rooms and
 * messages are gone by design.
 *
 * Protocol (identical to the Cloudflare Durable Object):
 *   client -> { t: "join" | "next" | "msg" | "typing" | "stop" }
 *   server -> { t: "online" | "country" | "waiting" | "room" |
 *               "msg" | "typing" | "stop" | "member-left" | "busy" }
 */

import { randomUUID } from "node:crypto";

export const ROOM_SIZE = 4;
const GATHER_MS = 3_200;
const MAX_MESSAGE_LENGTH = 1_000;
const MAX_FRAME_BYTES = 8_192;
const BOT_ROOM_LIMIT_MS = 60_000;
/** A requeued visitor gets a short head start so a fresh room forms ASAP. */
const READY_EARLY_MS = 900;
/**
 * The crowd number is cosmetic (the UI simulates its own), so it is only sent
 * to the socket that just connected. Fanning it out to every socket on every
 * connect/disconnect was pure outbound bandwidth and contributed to hitting
 * host transfer limits.
 */

/* --------------------------------------------------------------- game rules */

const TTT_LINES = [
  [0, 1, 2],
  [3, 4, 5],
  [6, 7, 8],
  [0, 3, 6],
  [1, 4, 7],
  [2, 5, 8],
  [0, 4, 8],
  [2, 4, 6],
];

const RPS_CHOICES = ["rock", "paper", "scissors"];
const RPS_BEATS = { rock: "scissors", paper: "rock", scissors: "paper" };
const RPS_WINS = 2;
const RPS_PICK_MS = 10_000;
const RPS_REVEAL_MS = 2_600;

const BOT_COUNTRIES = [
  ["IN", "India"],
  ["PK", "Pakistan"],
  ["BD", "Bangladesh"],
  ["NP", "Nepal"],
  ["LK", "Sri Lanka"],
  ["BT", "Bhutan"],
  ["MV", "Maldives"],
  ["AF", "Afghanistan"],
  ["US", "United States"],
  ["GB", "United Kingdom"],
  ["CA", "Canada"],
  ["IE", "Ireland"],
  ["BR", "Brazil"],
  ["MX", "Mexico"],
  ["AR", "Argentina"],
  ["CL", "Chile"],
  ["CO", "Colombia"],
  ["PE", "Peru"],
  ["VE", "Venezuela"],
  ["EC", "Ecuador"],
  ["BO", "Bolivia"],
  ["PY", "Paraguay"],
  ["UY", "Uruguay"],
  ["GT", "Guatemala"],
  ["CR", "Costa Rica"],
  ["PA", "Panama"],
  ["SV", "El Salvador"],
  ["HN", "Honduras"],
  ["NI", "Nicaragua"],
  ["JM", "Jamaica"],
  ["CU", "Cuba"],
  ["DO", "Dominican Republic"],
  ["HT", "Haiti"],
  ["TT", "Trinidad and Tobago"],
  ["PR", "Puerto Rico"],
  ["NG", "Nigeria"],
  ["KE", "Kenya"],
  ["ZA", "South Africa"],
  ["EG", "Egypt"],
  ["GH", "Ghana"],
  ["ET", "Ethiopia"],
  ["TZ", "Tanzania"],
  ["UG", "Uganda"],
  ["ZW", "Zimbabwe"],
  ["SN", "Senegal"],
  ["CM", "Cameroon"],
  ["CI", "Côte d'Ivoire"],
  ["MZ", "Mozambique"],
  ["BW", "Botswana"],
  ["NA", "Namibia"],
  ["RW", "Rwanda"],
  ["MA", "Morocco"],
  ["DZ", "Algeria"],
  ["TN", "Tunisia"],
  ["PH", "Philippines"],
  ["ID", "Indonesia"],
  ["MY", "Malaysia"],
  ["SG", "Singapore"],
  ["VN", "Vietnam"],
  ["TH", "Thailand"],
  ["KH", "Cambodia"],
  ["MM", "Myanmar"],
  ["LA", "Laos"],
  ["BN", "Brunei"],
  ["MN", "Mongolia"],
  ["KZ", "Kazakhstan"],
  ["UZ", "Uzbekistan"],
  ["AU", "Australia"],
  ["NZ", "New Zealand"],
  ["PG", "Papua New Guinea"],
  ["FJ", "Fiji"],
  ["DE", "Germany"],
  ["FR", "France"],
  ["ES", "Spain"],
  ["IT", "Italy"],
  ["PT", "Portugal"],
  ["NL", "Netherlands"],
  ["BE", "Belgium"],
  ["LU", "Luxembourg"],
  ["CH", "Switzerland"],
  ["AT", "Austria"],
  ["PL", "Poland"],
  ["CZ", "Czechia"],
  ["SK", "Slovakia"],
  ["SI", "Slovenia"],
  ["HU", "Hungary"],
  ["RO", "Romania"],
  ["BG", "Bulgaria"],
  ["HR", "Croatia"],
  ["RS", "Serbia"],
  ["GR", "Greece"],
  ["SE", "Sweden"],
  ["NO", "Norway"],
  ["DK", "Denmark"],
  ["FI", "Finland"],
  ["IS", "Iceland"],
  ["MT", "Malta"],
  ["CY", "Cyprus"],
  ["EE", "Estonia"],
  ["LV", "Latvia"],
  ["LT", "Lithuania"],
  ["UA", "Ukraine"],
  ["BY", "Belarus"],
  ["MD", "Moldova"],
  ["TR", "Turkey"],
  ["RU", "Russia"],
  ["AM", "Armenia"],
  ["GE", "Georgia"],
  ["AZ", "Azerbaijan"],
  ["AE", "United Arab Emirates"],
  ["SA", "Saudi Arabia"],
  ["QA", "Qatar"],
  ["IL", "Israel"],
  ["JO", "Jordan"],
  ["LB", "Lebanon"],
  ["IQ", "Iraq"],
  ["IR", "Iran"],
  ["CN", "China"],
  ["JP", "Japan"],
  ["KR", "South Korea"],
];

/**
 * Bot dialogue is generated from templates + slots instead of a fixed list.
 * The template space is large (hundreds of thousands of combinations) and
 * every emitted line is recorded in `usedLines`, so a bot never repeats an
 * exact line for the life of this process.
 *
 * Roasts are playful. They never use slurs, threats, sexual content, or
 * references to protected traits.
 */
const BOT_SLOTS = {
  opener: [
    "hey",
    "hi",
    "hello",
    "yo",
    "heyy",
    "hi hi",
    "good to see you",
    "what's up",
  ],
  tail: [
    "how's it going?",
    "what's up?",
    "first time here",
    "hope you're all good",
    "nice to meet you all",
    "let's keep it weird",
    "who's awake?",
    "coffee acquired",
    "here we go again",
    "be nice to me",
  ],
  emoji: ["👋", "🙂", "😅", "✨", "☕", "🌙", "🔥", "😎", "🫡", "👀", "🧃", "🪴"],
  weakness: [
    "still uses Internet Explorer",
    "thinks 2 + 2 is 22",
    "claps when the plane lands",
    "argues with autocorrect",
    "gets winded opening a PDF",
    "has 47 tabs open and no answers",
    "screenshots their own texts",
    "reheats coffee in the microwave",
    "types with one finger and still misses",
    "thinks a VPN is a sandwich",
    "gets lost in a straight hallway",
    "asks Siri for directions to the kitchen",
    "prints emails to read them",
    "uses caps lock as punctuation",
    "has a favorite spreadsheet",
    "calls the fridge 'the cold cupboard'",
    "believes in the 5-second rule for soup",
    "sets 12 alarms and sleeps through all of them",
    "loses at rock-paper-scissors to a rock",
    "reads terms and conditions for fun",
    "waves at automatic doors",
    "thinks buffering is a personality trait",
    "opens a new tab to Google 'new tab'",
    "has never won a game of solitaire",
    "brews tea in the microwave",
    "says 'you too' to the waiter",
    "still uses a mousepad as a coaster",
    "has a ringtone from 2007",
    "quotes their own tweets",
    "believes their phone listens to them",
  ],
  adjective: [
    "about as useful as a screen door on a submarine",
    "as sharp as a bowling ball",
    "as subtle as a fire alarm",
    "as reliable as a paper umbrella",
    "as intimidating as a kitten in a sweater",
    "as fast as a Windows update",
    "as organized as a junk drawer",
    "as graceful as a shopping cart",
    "as convincing as a fake ID",
    "as warm as a server room",
    "as fun as a mandatory meeting",
    "as memorable as a terms of service page",
    "one browser update away from a breakdown",
    "a walking group project",
  ],
  insultNoun: [
    "a pop-up ad",
    "a 404 error",
    "a group project where nobody did the work",
    "a low-battery notification",
    "a CAPTCHA that keeps failing",
    "a software update at the worst possible time",
    "a shopping cart with one bad wheel",
    "an unskippable ad",
    "a meeting that could have been an email",
    "a 'reply all' chain",
    "a phone at 1%",
    "a buffering video",
    "a password reset email",
    "a mute button that doesn't work",
    "a paper umbrella",
    "a screen door on a submarine",
    "a chocolate teapot",
    "a garden gnome with anxiety",
    "a ringtone from 2007",
    "a terms and conditions page",
  ],
  object: [
    "personality",
    "wifi",
    "sense of timing",
    "last brain cell",
    "keyboard",
    "grip on reality",
    "rizz",
    "street cred",
    "attention span",
    "sense of direction",
    "phone battery",
    "social life",
    "gaming chair",
    "profile picture",
  ],
  activity: [
    "arguing with a chatbot",
    "losing to the microwave",
    "refreshing the same page",
    "reading the manual",
    "googling 'how to read'",
    "taking a personality quiz",
    "asking the group chat for advice",
    "practicing their shocked face",
    "reheating leftovers",
    "organizing their tabs",
    "watching paint dry",
    "waiting for the bus",
    "loading a PDF",
  ],
  burnClause: [
    "you have the energy of a pop-up ad",
    "you have the comedic timing of a buffering video",
    "you have the personality of a terms of service page",
    "you have the charisma of a CAPTCHA",
    "you have the social skills of a microwave beep",
    "you have the survival instincts of a chocolate teapot",
    "you have the presence of a low-battery notification",
    "you have the confidence of a fake ID",
    "you have the warmth of a server room",
    "you have the organization of a junk drawer",
  ],
};

const BOT_TEMPLATES = {
  greeting: [
    "hey everyone {emoji}",
    "hi hi {emoji}",
    "hello from {country} {emoji}",
    "yo, what's up? {emoji}",
    "hey {target}, how's it going?",
    "hi all, {tail}",
    "good to be here {emoji}",
    "hey strangers, {tail}",
    "{opener} {target} {emoji}",
    "morning / evening / night, whichever applies {emoji}",
  ],
  botRoast: [
    "{target}, {weakness}. pick a struggle.",
    "{target}, you're {adjective}. sit down.",
    "bold words from someone who {weakness}, {target}.",
    "{target}, your {object} called — it wants a refund.",
    "{target}, I've seen {activity} with more charisma.",
    "{target} really woke up and chose to be {adjective}.",
    "{target}, you're the reason the block button exists.",
    "someone tell {target} that {activity} isn't a personality.",
    "{target}, your {object} is fighting for its life.",
    "{target}, the person who {weakness} is giving ME advice?",
    "{target}, you bring nothing to the table and the table is missing a leg.",
  ],
  comeback: [
    "{target}, that's rich coming from someone who {weakness}.",
    "at least I'm not {adjective}, {target}.",
    "{target}, I'd argue but you're clearly unarmed.",
    "says the one who {weakness}, {target}.",
    "{target}, you couldn't roast a marshmallow.",
    "I'd take that seriously if your {object} worked, {target}.",
    "{target}, your comeback has a loading screen.",
    "wow, {target} discovered insults. proud of you.",
    "{target}, even your {object} disagrees with you.",
    "{target}, the person who {weakness} is giving ME advice?",
  ],
  userRoast: [
    "{target}, {burnClause}. welcome to the chat.",
    "{target}, you're {adjective}. enjoy your stay.",
    "oh look, {target} joined. everyone act natural.",
    "{target}, your {object} called — it's filing a complaint.",
    "{target}, I've seen {activity} with better social skills.",
    "{target}, you're the human version of {insultNoun}.",
    "everyone, {target} has arrived. lower your expectations.",
    "{target}, you bring nothing to the table and the table is missing a leg.",
    "imagine being {target} and {adjective}.",
    "{target}, {weakness}. bold entrance.",
    "nice of {target} to show up. {burnClause}.",
  ],
  goodbye: [
    "alright, i should get going — nice meeting you, {target}!",
    "gotta run, {target}. this was fun {emoji}",
    "okay i'm off, {target}. take care",
    "brb, real life calls. bye {target}!",
    "my battery is dying, {target}. later!",
    "i'm out. don't burn the place down, {target}.",
    "time to go. {target}, try not to miss me too much.",
    "alright, {target}, i'm heading out. {emoji}",
  ],
};

let regionNames = null;
try {
  regionNames = new Intl.DisplayNames(["en"], { type: "region" });
} catch {
  regionNames = null;
}

export function countryName(code) {
  if (!/^[A-Z]{2}$/.test(code)) return "";
  try {
    return regionNames?.of(code) ?? code;
  } catch {
    return code;
  }
}

export function normalizeMessage(raw) {
  if (typeof raw !== "string") return null;

  const cleaned = raw
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim();

  if (!cleaned) return null;

  return Array.from(cleaned).slice(0, MAX_MESSAGE_LENGTH).join("");
}

export function sendJson(ws, payload) {
  if (!ws || ws.readyState !== 1) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // The socket can close between the readyState check and send().
  }
}

function randomBetween(min, max) {
  return min + Math.random() * (max - min);
}

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function shuffle(list) {
  const copy = [...list];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1));
    [copy[index], copy[swap]] = [copy[swap], copy[index]];
  }
  return copy;
}

/**
 * Replace {placeholders} with context values (for example a target handle) or
 * a random pick from BOT_SLOTS. Unknown placeholders are dropped.
 */
function fillTemplate(template, context) {
  return template.replace(/\{(\w+)\}/g, (_, key) => {
    if (context && Object.prototype.hasOwnProperty.call(context, key)) {
      return String(context[key]);
    }
    const pool = BOT_SLOTS[key];
    return pool && pool.length > 0 ? pick(pool) : "";
  });
}

function createMember({ code = "", bot = false } = {}) {
  return {
    id: bot ? `bot-${randomUUID()}` : randomUUID(),
    code,
    name: countryName(code),
    handle: "",
    bot,
    state: "idle",
    roomId: null,
    joinedAt: 0,
    ws: null,
  };
}

export class Lobby {
  constructor() {
    /** roomId -> room. The single source of truth for this process. */
    this.rooms = new Map();
    /** memberId -> real member (bots live only in room.members). */
    this.members = new Map();
    /** ws -> member, and the reverse list used for online counts. */
    this.bySocket = new WeakMap();
    this.sockets = new Set();
    /** Everyone waiting for a room, oldest first. */
    this.waiting = [];
    this.formationTimer = null;
    /** Lowercased bot lines already sent, so bots never repeat themselves. */
    this.usedLines = new Set();
  }

  /* ---------------------------------------------------------------- sockets */

  connect(ws, { code = "" } = {}) {
    const member = createMember({ code });
    member.ws = ws;

    this.members.set(member.id, member);
    this.bySocket.set(ws, member);
    this.sockets.add(ws);

    sendJson(ws, { t: "country", code: member.code, name: member.name });
    sendJson(ws, { t: "online", count: this.onlineCount() });

    return member;
  }

  handleMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > MAX_FRAME_BYTES) return;

    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    if (typeof data.t !== "string") return;

    const member = this.bySocket.get(ws);
    if (!member) return;

    switch (data.t) {
      case "join":
        this.applyClientCountry(member, data.country);
        this.join(member);
        break;
      case "next":
        this.next(member);
        break;
      case "msg":
        this.message(member, data.m);
        break;
      case "typing":
        this.typing(member, true);
        break;
      case "stop":
        this.typing(member, false);
        break;
      case "game":
        this.handleGame(member, data);
        break;
      default:
        break;
    }
  }

  handleClose(ws) {
    const member = this.bySocket.get(ws);
    if (!member) return;

    if (member.state === "in-room") {
      this.leaveRoom(member);
    } else {
      this.removeFromWaiting(member);
    }

    member.state = "idle";
    member.roomId = null;
    member.ws = null;

    this.members.delete(member.id);
    this.bySocket.delete(ws);
    this.sockets.delete(ws);

    this.scheduleFormation();
  }

  onlineCount() {
    return this.sockets.size;
  }

  /* ------------------------------------------------------------ room entry */

  join(member) {
    if (member.state === "in-room") return;
    if (member.state === "waiting") {
      sendJson(member.ws, { t: "waiting" });
      return;
    }
    this.enqueue(member);
  }

  /**
   * Cosmetic country hint sent by the page (`join.country`), because the
   * frontend host (Vercel) knows the visitor's country but the backend host
   * does not. Only used when no trusted proxy header supplied one, and never
   * for anything security-relevant.
   */
  applyClientCountry(member, country) {
    if (member.code) return;
    if (typeof country !== "string") return;
    const code = country.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(code)) return;
    member.code = code;
    member.name = countryName(code);
  }

  next(member) {
    if (member.state === "in-room") this.leaveRoom(member);
    this.enqueue(member);
  }

  enqueue(member, readyInMs) {
    const joinedAt =
      readyInMs === undefined
        ? Date.now()
        : Date.now() - Math.max(0, GATHER_MS - readyInMs);

    member.state = "waiting";
    member.roomId = null;
    member.joinedAt = joinedAt;
    this.waiting.push(member);

    sendJson(member.ws, { t: "waiting" });
    this.scheduleFormation();
  }

  removeFromWaiting(member) {
    this.waiting = this.waiting.filter((entry) => entry !== member);
  }

  /**
   * Mirrors the Durable Object alarm: form a room as soon as four people are
   * waiting, otherwise wait until the oldest visitor's gather window closes.
   */
  scheduleFormation() {
    if (this.formationTimer) {
      clearTimeout(this.formationTimer);
      this.formationTimer = null;
    }

    this.pruneWaiting();
    if (this.waiting.length === 0) return;

    if (this.waiting.length >= ROOM_SIZE) {
      this.formRooms();
      return;
    }

    const oldest = this.waiting[0];
    const delay = Math.max(50, oldest.joinedAt + GATHER_MS - Date.now());
    this.formationTimer = setTimeout(() => {
      this.formationTimer = null;
      this.formRooms();
    }, delay);
  }

  pruneWaiting() {
    this.waiting = this.waiting.filter(
      (member) =>
        member.state === "waiting" &&
        member.ws &&
        member.ws.readyState === 1,
    );
  }

  formRooms() {
    this.pruneWaiting();

    let guard = 0;
    while (this.waiting.length >= ROOM_SIZE && guard < 1_000) {
      guard += 1;
      this.createRoom(this.waiting.slice(0, ROOM_SIZE));
      this.pruneWaiting();
    }

    const oldest = this.waiting[0];
    if (oldest && Date.now() - oldest.joinedAt >= GATHER_MS) {
      this.createRoom(this.waiting.slice());
    }

    if (this.waiting.length > 0) this.scheduleFormation();
  }

  createRoom(group) {
    const real = group.filter(
      (member) =>
        member.state === "waiting" &&
        member.ws &&
        member.ws.readyState === 1,
    );
    if (real.length === 0) return;

    for (const member of real) {
      this.removeFromWaiting(member);
      member.state = "in-room";
    }

    const room = {
      id: randomUUID(),
      members: [],
      createdAt: Date.now(),
      timers: new Set(),
      lastReplyAt: new Map(),
      ignoredStreak: 0,
      ending: false,
      game: null,
    };

    for (const member of real) {
      member.roomId = room.id;
      room.members.push(member);
    }

    // The backend host may not know where a visitor is (no proxy country
    // header). Instead of "Stranger" with no flag, give them a random country
    // handle; the banner says the flags are shuffled for fun.
    const usedCodes = new Set(
      room.members.map((member) => member.code).filter(Boolean),
    );
    for (const member of room.members) {
      if (member.code) continue;
      let country = pick(BOT_COUNTRIES);
      for (
        let attempt = 0;
        attempt < 12 && usedCodes.has(country[0]);
        attempt += 1
      ) {
        country = pick(BOT_COUNTRIES);
      }
      usedCodes.add(country[0]);
      member.code = country[0];
      member.name = countryName(country[0]);
    }

    this.fillWithBots(room);
    this.assignHandles(room);

    this.rooms.set(room.id, room);
    this.publishRoom(room);
    this.startBots(room);
  }

  fillWithBots(room) {
    const used = new Set(room.members.map((member) => member.code));

    while (room.members.length < ROOM_SIZE) {
      let country = pick(BOT_COUNTRIES);
      for (let attempt = 0; attempt < 12 && used.has(country[0]); attempt += 1) {
        country = pick(BOT_COUNTRIES);
      }
      used.add(country[0]);

      const bot = createMember({ code: country[0], bot: true });
      bot.roomId = room.id;
      bot.state = "in-room";
      room.members.push(bot);
    }
  }

  assignHandles(room) {
    const counts = new Map();

    for (const member of room.members) {
      const base = member.name || "Stranger";
      const seen = (counts.get(base) ?? 0) + 1;
      counts.set(base, seen);
      member.handle = seen === 1 ? base : `${base} ${seen}`;
    }
  }

  publishRoom(room) {
    const roster = room.members.map(({ id, code, name, handle }) => ({
      id,
      code,
      name,
      handle,
    }));

    for (const member of room.members) {
      if (member.bot) continue;
      sendJson(member.ws, {
        t: "room",
        id: room.id,
        you: member.id,
        members: roster,
      });
    }
  }

  /* ---------------------------------------------------------------- relay */

  message(member, raw) {
    const room = this.roomOf(member);
    if (!room) return;

    const text = normalizeMessage(raw);
    if (!text) return;

    this.broadcastToRoom(
      room,
      {
        t: "msg",
        from: member.id,
        m: text,
        code: member.code,
        name: member.name,
        handle: member.handle,
      },
      member.id,
    );

    this.maybeBotReply(room, member);
  }

  typing(member, on) {
    const room = this.roomOf(member);
    if (!room) return;

    this.broadcastToRoom(
      room,
      { t: on ? "typing" : "stop", from: member.id },
      member.id,
    );
  }

  broadcastToRoom(room, payload, exceptId) {
    for (const member of room.members) {
      if (member.bot || member.id === exceptId) continue;
      sendJson(member.ws, payload);
    }
  }

  leaveRoom(member) {
    const room = this.roomOf(member);
    if (!room) {
      member.state = "idle";
      member.roomId = null;
      return;
    }

    room.members = room.members.filter((entry) => entry.id !== member.id);

    this.broadcastToRoom(room, {
      t: "member-left",
      id: member.id,
      code: member.code,
      name: member.name,
      handle: member.handle,
    });

    this.dropGameFor(room, member);

    member.state = "idle";
    member.roomId = null;

    if (room.members.some((entry) => !entry.bot)) {
      this.publishRoom(room);
    } else {
      this.destroyRoom(room);
    }
  }

  roomOf(member) {
    if (!member.roomId) return null;
    return this.rooms.get(member.roomId) ?? null;
  }

  destroyRoom(room) {
    for (const timer of room.timers) clearTimeout(timer);
    room.timers.clear();
    this.clearGame(room);
    this.rooms.delete(room.id);
  }

  schedule(room, delay, callback) {
    const timer = setTimeout(() => {
      room.timers.delete(timer);
      if (this.rooms.get(room.id) !== room) return;
      callback();
    }, delay);

    room.timers.add(timer);
  }

  /* ----------------------------------------------------------------- games */

  /**
   * Games are opt-in, ephemeral and room-scoped. State lives on `room.game`,
   * every timer is tracked on `game.timers`, and each callback checks that the
   * game is still the room's current one, so nothing can fire after a stop,
   * a disconnect or the 60 s cap.
   */
  handleGame(member, data) {
    const room = this.roomOf(member);
    if (!room) return;

    switch (data.a) {
      case "start":
        this.startGame(room, member, data.game);
        break;
      case "join":
        this.joinGame(room, member);
        break;
      case "move":
        this.moveGame(room, member, data.index);
        break;
      case "pick":
        this.pickGame(room, member, data.choice);
        break;
      case "stop":
        this.stopGame(room, member);
        break;
      default:
        break;
    }
  }

  gameError(member, message) {
    sendJson(member.ws, { t: "game", a: "error", message });
  }

  playerEntry(member) {
    return { id: member.id, handle: member.handle, bot: member.bot };
  }

  gameView(game) {
    const view = {
      id: game.id,
      kind: game.kind,
      status: game.status,
      host: game.hostId,
      players: game.players.map((member) => this.playerEntry(member)),
      winner: game.winner,
      reason: game.reason,
    };

    if (game.kind === "ttt") {
      view.board = [...game.board];
      view.turn = game.turn;
      view.winningLine = game.winningLine;
      view.marks = Object.fromEntries(
        game.players.map((member, index) => [member.id, index === 0 ? "X" : "O"]),
      );
    } else {
      view.round = game.round;
      view.score = Object.fromEntries(
        game.players.map((member) => [member.id, game.score.get(member.id) ?? 0]),
      );
      view.ready = game.players
        .filter((member) => game.picks.has(member.id))
        .map((member) => member.id);
      view.revealed = game.revealed;
      view.roundWinner = game.roundWinner;
      if (game.revealed) {
        view.picks = Object.fromEntries(game.picks);
      }
    }

    return view;
  }

  broadcastGame(room, game) {
    if (this.rooms.get(room.id) !== room) return;
    this.broadcastToRoom(room, {
      t: "game",
      a: "state",
      view: this.gameView(game),
    });
  }

  scheduleGame(room, game, delay, callback) {
    const timer = setTimeout(() => {
      game.timers.delete(timer);
      if (room.game !== game) return;
      callback();
    }, delay);
    game.timers.add(timer);
  }

  clearGame(room) {
    const game = room.game;
    if (!game) return;
    for (const timer of game.timers) clearTimeout(timer);
    game.timers.clear();
    room.game = null;
  }

  startGame(room, member, kind) {
    if (kind !== "ttt" && kind !== "rps") return;
    if (room.game) {
      if (room.game.status !== "done") {
        this.gameError(member, "A game is already running in this room.");
        return;
      }
      this.clearGame(room);
    }

    const game = {
      id: randomUUID(),
      kind,
      hostId: member.id,
      players: [member],
      status: "waiting",
      winner: null,
      reason: "",
      timers: new Set(),
      // Tic-tac-toe
      board: Array(9).fill(null),
      turn: null,
      winningLine: null,
      // Rock-paper-scissors
      round: 1,
      score: new Map(),
      picks: new Map(),
      revealed: false,
      roundWinner: null,
    };

    room.game = game;
    this.broadcastGame(room, game);

    // A lone visitor should still be able to play RPS: a bot takes the seat.
    if (kind === "rps" && this.isSoloRoom(room)) {
      const bot = pick(room.members.filter((entry) => entry.bot));
      if (bot) this.addRpsPlayer(room, game, bot);
    }
  }

  joinGame(room, member) {
    const game = room.game;
    if (!game || game.status !== "waiting") return;
    if (game.players.some((player) => player.id === member.id)) return;

    game.players.push(member);

    if (game.kind === "ttt") {
      game.status = "playing";
      game.turn = game.players[0].id;
      this.broadcastGame(room, game);
    } else {
      this.beginRps(room, game);
    }
  }

  moveGame(room, member, index) {
    const game = room.game;
    if (!game || game.kind !== "ttt" || game.status !== "playing") return;
    if (!game.players.some((player) => player.id === member.id)) return;
    if (game.turn !== member.id) {
      this.gameError(member, "Not your turn.");
      return;
    }
    if (!Number.isInteger(index) || index < 0 || index > 8) return;
    if (game.board[index]) return;

    const mark = game.players[0].id === member.id ? "X" : "O";
    game.board[index] = mark;

    const line = TTT_LINES.find(
      ([a, b, c]) =>
        game.board[a] &&
        game.board[a] === game.board[b] &&
        game.board[a] === game.board[c],
    );

    if (line) {
      game.status = "done";
      game.winner = member.id;
      game.winningLine = line;
      game.reason = `${mark} wins`;
    } else if (game.board.every(Boolean)) {
      game.status = "done";
      game.winner = null;
      game.reason = "Draw";
    } else {
      game.turn = game.players.find((player) => player.id !== member.id).id;
    }

    this.broadcastGame(room, game);
  }

  addRpsPlayer(room, game, member) {
    if (game.players.length >= 2) return;
    game.players.push(member);
    if (game.players.length === 2) this.beginRps(room, game);
    else this.broadcastGame(room, game);
  }

  beginRps(room, game) {
    game.status = "playing";
    game.round = 1;
    for (const player of game.players) game.score.set(player.id, 0);
    this.startRpsRound(room, game);
  }

  startRpsRound(room, game) {
    if (room.game !== game || game.status !== "playing") return;

    game.picks.clear();
    game.revealed = false;
    game.roundWinner = null;
    this.broadcastGame(room, game);

    // Bots decide quickly; humans get the full window.
    for (const player of game.players) {
      if (!player.bot) continue;
      this.scheduleGame(room, game, randomBetween(800, 2_400), () => {
        this.setRpsPick(room, game, player, pick(RPS_CHOICES));
      });
    }

    // Anyone who never picks gets a random choice, so a round always resolves.
    this.scheduleGame(room, game, RPS_PICK_MS, () => {
      if (game.revealed) return;
      for (const player of game.players) {
        if (!game.picks.has(player.id)) {
          game.picks.set(player.id, pick(RPS_CHOICES));
        }
      }
      this.revealRps(room, game);
    });
  }

  pickGame(room, member, choice) {
    const game = room.game;
    if (!game || game.kind !== "rps") return;
    this.setRpsPick(room, game, member, choice);
  }

  setRpsPick(room, game, member, choice) {
    if (room.game !== game || game.status !== "playing" || game.revealed) return;
    if (!game.players.some((player) => player.id === member.id)) return;
    if (game.picks.has(member.id)) return;
    if (!RPS_CHOICES.includes(choice)) return;

    game.picks.set(member.id, choice);

    if (game.picks.size === game.players.length) {
      this.revealRps(room, game);
    } else {
      this.broadcastGame(room, game);
    }
  }

  revealRps(room, game) {
    if (room.game !== game || game.revealed) return;

    for (const timer of game.timers) clearTimeout(timer);
    game.timers.clear();

    game.revealed = true;
    const [first, second] = game.players;
    const firstPick = game.picks.get(first.id);
    const secondPick = game.picks.get(second.id);

    game.roundWinner =
      firstPick === secondPick
        ? null
        : RPS_BEATS[firstPick] === secondPick
          ? first.id
          : second.id;

    if (game.roundWinner) {
      game.score.set(
        game.roundWinner,
        (game.score.get(game.roundWinner) ?? 0) + 1,
      );
    }

    const champion = game.players.find(
      (player) => (game.score.get(player.id) ?? 0) >= RPS_WINS,
    );

    if (champion) {
      game.status = "done";
      game.winner = champion.id;
      game.reason = "best of three";
    }

    this.broadcastGame(room, game);
    if (champion) return;

    this.scheduleGame(room, game, RPS_REVEAL_MS, () => {
      game.round += 1;
      this.startRpsRound(room, game);
    });
  }

  stopGame(room, member) {
    const game = room.game;
    if (!game) return;
    const involved =
      game.hostId === member.id ||
      game.players.some((player) => player.id === member.id);
    if (!involved) {
      this.gameError(member, "Only a player can stop the game.");
      return;
    }

    this.clearGame(room);
    this.broadcastToRoom(room, { t: "game", a: "stop" });
  }

  /** End a running game because one of its people left the room. */
  dropGameFor(room, member) {
    const game = room.game;
    if (!game) return;
    const involved =
      game.hostId === member.id ||
      game.players.some((player) => player.id === member.id);
    if (!involved) return;

    this.clearGame(room);
    this.broadcastToRoom(room, {
      t: "game",
      a: "stop",
      reason: "A player left the room.",
    });
  }

  /* ----------------------------------------------------------------- bots */

  isSoloRoom(room) {
    return room.members.filter((member) => !member.bot).length === 1;
  }

  startBots(room) {
    const bots = room.members.filter((member) => member.bot);
    if (bots.length === 0) return;

    // Every bot seat greets on a staggered schedule so a new room visibly has
    // people in it.
    shuffle(bots).forEach((bot, index) => {
      const delay = randomBetween(900, 2_100) + index * randomBetween(600, 1_300);
      this.schedule(room, delay, () => {
        this.botSpeak(
          room,
          bot,
          this.pickFreshLine("greeting", {
            target: "everyone",
            country: bot.name,
          }),
        );
      });
    });

    if (!this.isSoloRoom(room)) return;

    const real = room.members.find((member) => !member.bot);
    const target = real?.handle || "you";
    const lineup = shuffle(bots);

    // A solo room gets exactly three roast lines after the greetings, then
    // silence. Six bot messages total (three greetings + three roasts) keeps
    // bot timer/CPU traffic minimal while still making the room feel alive.
    this.schedule(room, 5_500, () => {
      if (room.ending) return;
      const attacker = lineup[0] ?? bots[0];
      const victim = lineup[1] ?? lineup[0] ?? bots[0];
      this.botSpeak(
        room,
        attacker,
        this.pickFreshLine("botRoast", { target: victim.handle }),
      );
    });

    this.schedule(room, 7_800, () => {
      if (room.ending) return;
      const attacker = lineup[1] ?? lineup[0] ?? bots[0];
      const victim = lineup[0] ?? lineup[1] ?? bots[0];
      this.botSpeak(
        room,
        attacker,
        this.pickFreshLine("comeback", { target: victim.handle }),
      );
    });

    this.schedule(room, 10_000, () => {
      if (room.ending) return;
      const attacker = lineup[2] ?? lineup[0] ?? bots[0];
      this.botSpeak(
        room,
        attacker,
        this.pickFreshLine("userRoast", { target }),
      );
    });

    this.schedule(room, BOT_ROOM_LIMIT_MS, () => this.endSoloRoom(room));
  }

  maybeBotReply(room, member) {
    const bots = room.members.filter((entry) => entry.bot);
    if (bots.length === 0) return;

    if (!this.isSoloRoom(room)) {
      // With two or more real people the bots only occasionally join in.
      if (Math.random() > 0.35) return;

      const now = Date.now();
      const bot = pick(bots);
      if (now - (room.lastReplyAt.get(bot.id) ?? 0) < 4_500) return;
      room.lastReplyAt.set(bot.id, now);

      this.schedule(room, randomBetween(900, 2_400), () => {
        if (room.ending) return;
        this.botSpeak(
          room,
          bot,
          this.pickFreshLine("userRoast", { target: member.handle || "you" }),
        );
      });
      return;
    }

    room.ignoredStreak += 1;

    const forced = room.ignoredStreak >= 2;
    if (!forced && Math.random() > 0.5) return;

    const now = Date.now();
    const eligible = bots.filter(
      (bot) => now - (room.lastReplyAt.get(bot.id) ?? 0) >= 4_500,
    );
    if (!forced && eligible.length === 0) return;

    const bot = pick(eligible.length > 0 ? eligible : bots);
    room.lastReplyAt.set(bot.id, now);
    room.ignoredStreak = 0;

    this.schedule(room, randomBetween(900, 2_400), () => {
      if (room.ending) return;
      this.botSpeak(
        room,
        bot,
        this.pickFreshLine("userRoast", { target: member.handle || "you" }),
      );
    });
  }

  botSpeak(room, bot, line) {
    if (this.rooms.get(room.id) !== room) return;
    if (!room.members.some((member) => member.id === bot.id)) return;
    if (typeof line !== "string" || !line) return;

    this.broadcastToRoom(room, { t: "typing", from: bot.id });

    this.schedule(room, randomBetween(600, 1_300), () => {
      if (!room.members.some((member) => member.id === bot.id)) return;
      this.broadcastToRoom(room, { t: "stop", from: bot.id });
      this.emitBotMessage(room, bot, line);
    });
  }

  emitBotMessage(room, bot, text) {
    this.broadcastToRoom(room, {
      t: "msg",
      from: bot.id,
      m: text,
      code: bot.code,
      name: bot.name,
      handle: bot.handle,
    });
  }

  /**
   * Pick a template, fill its slots, and retry until the exact line has never
   * been sent by any bot in this process. The template space is large enough
   * that the retry loop almost never exhausts.
   */
  pickFreshLine(kind, context) {
    const templates = BOT_TEMPLATES[kind];
    if (!templates || templates.length === 0) return "";

    for (let attempt = 0; attempt < 60; attempt += 1) {
      const line = fillTemplate(pick(templates), context)
        .replace(/\s+/g, " ")
        .trim();
      if (!line) continue;

      const key = line.toLowerCase();
      if (!this.usedLines.has(key)) {
        this.usedLines.add(key);
        return line;
      }
    }

    // Practically unreachable: append a rarely used emoji so even an exhausted
    // template pool cannot emit an exact duplicate.
    const fallback = `${fillTemplate(pick(templates), context)
      .replace(/\s+/g, " ")
      .trim()} ${pick(["🙃", "😬", "🫠", "💀", "🧍"])}`;
    this.usedLines.add(fallback.toLowerCase());
    return fallback;
  }

  /**
   * Solo rooms end after one minute: a bot says goodbye, the bots leave one by
   * one, and the remaining visitor is requeued into a fresh room.
   */
  endSoloRoom(room) {
    if (room.ending || !this.isSoloRoom(room)) return;
    room.ending = true;
    this.clearGame(room);

    // Drop every pending bot line/timer before the goodbye so a late chatter
    // callback cannot speak after the bot has left.
    for (const timer of room.timers) clearTimeout(timer);
    room.timers.clear();

    const bots = room.members.filter((member) => member.bot);
    const real = room.members.find((member) => !member.bot);
    if (bots.length === 0 || !real) return;

    this.botSpeak(
      room,
      bots[0],
      this.pickFreshLine("goodbye", { target: real.handle || "you" }),
    );

    let delay = 2_200;
    for (const bot of bots) {
      this.schedule(room, delay, () => {
        if (this.rooms.get(room.id) !== room) return;

        room.members = room.members.filter((entry) => entry.id !== bot.id);
        this.broadcastToRoom(room, {
          t: "member-left",
          id: bot.id,
          code: bot.code,
          name: bot.name,
          handle: bot.handle,
        });
      });
      delay += 650;
    }

    this.schedule(room, delay + 400, () => {
      if (this.rooms.get(room.id) !== room) return;

      room.members = room.members.filter((entry) => entry.id !== real.id);
      real.state = "idle";
      real.roomId = null;
      this.destroyRoom(room);
      this.enqueue(real, READY_EARLY_MS);
    });
  }
}
