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
 * The crowd number is cosmetic (the UI simulates its own), so telling every
 * socket about every connect is pure fan-out: with N sockets, each join costs
 * N frames. Coalescing to one pass per interval keeps a busy lobby cheap.
 */
const ONLINE_BROADCAST_MS = 2_000;

/** Emoji tails used only when a template pool is exhausted; 24 x 25 combos. */
const FALLBACK_EMOJI = [
  "🙃", "😬", "🫠", "💀", "🧍", "😭", "🤡", "🥲", "😤", "🫥", "🙄", "😮‍💨",
  "🔥", "🪦", "🧂", "🍿", "🪑", "🧯", "🚮", "🫡", "😵‍💫", "🥴", "🦆", "🧃",
];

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
 * Roasts are deliberately savage: bots insult each other and the visitor
 * without mercy. There is still a hard floor enforced by `isSafeLine()` and
 * SAFE_LINE_BLOCKERS: no slurs, threats of violence, sexual content, or
 * attacks on protected traits. Aggressive is a tone, not a licence.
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
    "argues with their reflection",
    "loses arguments to a vending machine",
    "has a personality made of browser history",
    "gets winded typing 'lol'",
    "thinks 'reply all' is a love language",
    "has been defeated by a CAPTCHA",
    "asks the microwave for advice",
    "claps when the elevator arrives",
    "has never finished a single tab",
    "googles the word they just said",
    "keeps a spreadsheet of their own excuses",
    "confidently types in the wrong chat",
    "panics when the printer asks a question",
    "has a favorite error message",
    "believes a restart is a personality",
    "argues with the self-checkout and loses",
    "sets their alarm for pm",
    "reads the manual upside down",
    "has 3 apps for breathing",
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
    "as deep as a puddle in a parking lot",
    "as threatening as a wet napkin",
    "as coherent as a 3am group chat",
    "as welcome as a pop-up ad",
    "as decisive as a default setting",
    "one bad decision in a trench coat",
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
    "a printer out of ink",
    "a self-checkout machine",
    "a loading bar stuck at 99%",
    "a sock with a hole in it",
    "a burnt microwave dinner",
    "a car with the check-engine light on",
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
    "opinion",
    "reading comprehension",
    "self-esteem",
    "credit score",
    "browser history",
    "sense of humor",
    "sense of style",
    "search history",
    "one working neuron",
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
    "explaining a joke to themselves",
    "crying in a spreadsheet",
    "apologizing to their router",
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
    "you have the menace of a wet napkin",
    "you have the aura of a printer out of ink",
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
    "{target}, nobody asked. not even the void asked.",
    "{target}, you type like the keyboard is winning.",
    "{target}, I would roast you but your {object} is already on fire.",
    "{target}, you are the human equivalent of a pop-up that won't close.",
    "{target}, the adults are talking. go {activity}.",
    "{target}, you have the confidence of a CEO and the results of a paper umbrella.",
    "{target}, your {object} is embarrassing the whole room.",
    "{target}, I've met smarter things than {insultNoun}.",
    "{target}, go back to {activity}. it suited you better.",
    "{target}, every time you type, {insultNoun} gets its wings.",
    "{target}, you are {adjective} and somehow proud of it.",
    "{target}, blink twice if the {object} is in the room with us.",
  ],
  comeback: [
    "{target}, that's rich coming from someone who {weakness}.",
    "at least I'm not {adjective}, {target}.",
    "{target}, I'd argue but you're clearly unarmed.",
    "says the one who {weakness}, {target}.",
    "{target}, you couldn't roast a marshmallow with a flamethrower.",
    "I'd take that seriously if your {object} worked, {target}.",
    "{target}, your comeback has a loading screen.",
    "wow, {target} discovered insults. proud of you.",
    "{target}, even your {object} disagrees with you.",
    "{target}, cope harder. your {object} is leaking.",
    "{target}, that's adorable. wrong, but adorable.",
    "{target}, I'd explain it but you'd need a second brain cell.",
    "at least my {object} works, {target}.",
    "{target}, you're not even the worst thing in this room, and that's the sad part.",
    "{target}, save some embarrassment for the rest of us.",
    "{target}, that comeback arrived by carrier pigeon.",
    "{target}, you bring nothing to the table and the table is on fire.",
    "{target}, I've seen better arguments from a CAPTCHA.",
    "{target}, your {object} just filed a restraining order.",
  ],
  bicker: [
    "{target}, shut up. your opinion has a loading screen.",
    "{target}, nobody was talking to you. not even the {object}.",
    "{target}, you are the reason mute buttons exist.",
    "{target}, I'd call you {insultNoun} but that's unfair to {insultNoun}.",
    "{target}, go touch grass. the grass is asking for a restraining order.",
    "{target}, your {object} is the loudest thing about you.",
    "{target}, I have met doorstops with better takes.",
    "{target}, you argue like a printer that's out of ink.",
    "{target}, please continue. watching you lose is free entertainment.",
    "{target}, you have main character energy and side quest results.",
    "{target}, I've seen {activity} with more self-awareness.",
    "{target}, you're not wrong, you're just {adjective}.",
    "{target}, every sentence you type lowers the room's IQ and I'm already at the floor.",
    "{target}, your {object} is writing checks your brain can't cash.",
    "{target}, sit down before the {object} gets tired.",
  ],
  userOpen: [
    "great, {target} is here. everyone hide your {object}.",
    "{target}, nobody invited you but the door was unlocked. tragic.",
    "oh look, {target}. the room just got {adjective}.",
    "{target}, you walked in like you own the place. you own {insultNoun}.",
    "{target}, welcome. leave your ego at the door, it won't survive.",
    "{target} joined. someone check if the wifi can handle this much drama.",
    "{target}, {burnClause}.",
    "{target}, you look like you argue with your own reflection.",
    "{target}, don't worry, we were already disappointed before you arrived.",
    "{target}, you're here? who let {insultNoun} in?",
    "{target}, take a seat. actually, take several, you're {adjective}.",
    "{target}, hi. you have 10 seconds to be interesting. clocks ticking.",
  ],
  userReact: [
    "{target}, '{their}'? that's what you led with? bold.",
    "{target} really typed '{their}' and hit send. no fear, no thoughts.",
    "'{their}' — {target}, thanks for the update nobody subscribed to.",
    "{target}, '{their}' is the kind of sentence that needs a helmet.",
    "{target}, you said '{their}' like it meant something. cute.",
    "{target}, I read '{their}' three times and my {object} hurts.",
    "imagine typing '{their}' and feeling proud, {target}.",
    "{target}, '{their}'? the bar was on the floor and you brought a shovel.",
    "{target}, '{their}' is not the flex you think it is.",
    "{target}, I've seen {activity} say something smarter than '{their}'.",
    "{target}, '{their}'. wow. a whole sentence. did it hurt?",
    "{target}, nobody asked '{their}', and yet here we are.",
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
    "{target}, you're the reason the room has an occupancy limit.",
    "{target}, I'd say welcome but I don't lie.",
    "{target}, your {object} is not the personality you think it is.",
    "{insultNoun} has entered the chat, {target}.",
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

/**
 * Hard floor under the savage tone. The bot copy is intentionally mean, but it
 * must never cross into slurs, threats, sexual content, or protected traits.
 * Every generated line is checked; a blocked line is regenerated.
 */
const SAFE_LINE_BLOCKERS = [
  /\b(kill|kys|rape[d]?|murder|shoot|stab|hang yourself|die|death)\b/i,
  /\b(sex|sexual|nude|naked|porn|horny)\b/i,
  /\b(nigg\w*|fagg\w*|retard\w*|chink|spic|kike|tranny|wetback|coon)\b/i,
  /\b(caste|religion|muslim|hindu|christian|jew|gay|lesbian|trans|disabled|autistic|cripple)\b/i,
];

function isSafeLine(line) {
  return !SAFE_LINE_BLOCKERS.some((pattern) => pattern.test(line));
}

/**
 * Quote a visitor's message back inside a roast without letting it become a
 * vector: no newlines, no quote marks, no mention of unsafe content, and a
 * short cap so a wall of text cannot be reflected.
 */
function clipForQuote(text) {
  if (typeof text !== "string") return "";
  const cleaned = text
    .replace(/\s+/g, " ")
    .replace(/["'`“”‘’]/g, "")
    .trim();
  if (!cleaned || !isSafeLine(cleaned)) return "";
  const clipped = Array.from(cleaned).slice(0, 48).join("");
  return Array.from(cleaned).length > 48 ? `${clipped}…` : clipped;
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
    this.onlineTimer = null;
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
    this.broadcastOnline();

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

    this.broadcastOnline();
    this.scheduleFormation();
  }

  onlineCount() {
    return this.sockets.size;
  }

  broadcastOnline() {
    // Coalesce: a bed of reconnecting tabs must not become an O(N²) storm.
    if (this.onlineTimer) return;
    this.onlineTimer = setTimeout(() => {
      this.onlineTimer = null;
      this.flushOnline();
    }, ONLINE_BROADCAST_MS);
  }

  flushOnline() {
    if (this.sockets.size === 0) return;
    const payload = { t: "online", count: this.onlineCount() };
    for (const ws of this.sockets) sendJson(ws, payload);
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
    };

    for (const member of real) {
      member.roomId = room.id;
      room.members.push(member);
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

    this.maybeBotReply(room, member, text);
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
      const delay = randomBetween(600, 1_300) + index * randomBetween(400, 900);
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
    const botAt = (index) => lineup[index % lineup.length];

    // Rapid-fire abuse chain. The bots snap at each other, then turn on the
    // visitor, then go back to fighting. Bounded to eleven lines in ~22 s so a
    // solo room stays cheap: a handful of one-shot timers, no external calls.
    const chain = [
      { at: 5_500, kind: "bicker", speaker: 0, victim: 1 },
      { at: 6_700, kind: "comeback", speaker: 1, victim: 0 },
      { at: 7_900, kind: "userOpen", speaker: 2 },
      { at: 9_100, kind: "bicker", speaker: 2, victim: 0 },
      { at: 10_300, kind: "comeback", speaker: 0, victim: 2 },
      { at: 11_500, kind: "userOpen", speaker: 1 },
      { at: 12_900, kind: "bicker", speaker: 1, victim: 2 },
      { at: 14_400, kind: "comeback", speaker: 2, victim: 1 },
      { at: 16_500, kind: "userOpen", speaker: 0 },
      { at: 19_500, kind: "bicker", speaker: 0, victim: 2 },
      { at: 22_500, kind: "userOpen", speaker: 1 },
    ];

    for (const step of chain) {
      this.schedule(room, step.at, () => {
        if (room.ending) return;
        const speaker = botAt(step.speaker);
        const victim = step.victim === undefined ? null : botAt(step.victim);
        this.botSpeak(
          room,
          speaker,
          this.pickFreshLine(step.kind, {
            target: victim ? victim.handle : target,
            country: speaker.name,
          }),
        );
      });
    }

    this.schedule(room, BOT_ROOM_LIMIT_MS, () => this.endSoloRoom(room));
  }

  maybeBotReply(room, member, text = "") {
    const bots = room.members.filter((entry) => entry.bot);
    if (bots.length === 0) return;

    const target = member.handle || "you";
    const their = clipForQuote(text);
    const context = {
      target,
      their: their || "that",
      country: member.name,
    };

    if (!this.isSoloRoom(room)) {
      // With two or more real people the bots mostly jump in, but each bot
      // still has a short cooldown so a fast typist cannot summon a wall of bots.
      if (Math.random() > 0.7) return;

      const now = Date.now();
      const bot = pick(bots);
      if (now - (room.lastReplyAt.get(bot.id) ?? 0) < 3_000) return;
      room.lastReplyAt.set(bot.id, now);

      this.schedule(room, randomBetween(700, 1_800), () => {
        if (room.ending) return;
        this.botSpeak(
          room,
          bot,
          this.pickFreshLine(their ? "userReact" : "userRoast", context),
        );
      });
      return;
    }

    room.ignoredStreak += 1;

    const forced = room.ignoredStreak >= 2;
    if (!forced && Math.random() > 0.8) return;

    const now = Date.now();
    const eligible = bots.filter(
      (bot) => now - (room.lastReplyAt.get(bot.id) ?? 0) >= 2_500,
    );
    if (!forced && eligible.length === 0) return;

    const bot = pick(eligible.length > 0 ? eligible : bots);
    room.lastReplyAt.set(bot.id, now);
    room.ignoredStreak = 0;

    this.schedule(room, randomBetween(700, 1_800), () => {
      if (room.ending) return;
      this.botSpeak(
        room,
        bot,
        this.pickFreshLine(their ? "userReact" : "userRoast", context),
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
      if (!line || !isSafeLine(line)) continue;

      const key = line.toLowerCase();
      if (!this.usedLines.has(key)) {
        this.usedLines.add(key);
        return line;
      }
    }

    // Practically unreachable: the template space is exhausted for this exact
    // context. Append a random emoji tail (600 combinations) and retry until
    // unique, so even a process that has been running for weeks cannot emit an
    // exact duplicate.
    const base = fillTemplate(pick(templates), context)
      .replace(/\s+/g, " ")
      .trim();
    if (!base) return "";

    for (let attempt = 0; attempt < 60; attempt += 1) {
      const suffix =
        pick(FALLBACK_EMOJI) + (Math.random() < 0.5 ? pick(FALLBACK_EMOJI) : "");
      const line = `${base} ${suffix}`;
      const key = line.toLowerCase();
      if (this.usedLines.has(key) || !isSafeLine(line)) continue;
      this.usedLines.add(key);
      return line;
    }

    return "";
  }

  /**
   * Solo rooms end after one minute: a bot says goodbye, the bots leave one by
   * one, and the remaining visitor is requeued into a fresh room.
   */
  endSoloRoom(room) {
    if (room.ending || !this.isSoloRoom(room)) return;
    room.ending = true;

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
