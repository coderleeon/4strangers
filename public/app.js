"use strict";

const MAX_MESSAGE_LENGTH = 1000;
const MAX_MESSAGES = 400;
const TYPING_PING_MS = 1500;
const TYPING_STOP_MS = 1400;
const TYPING_HIDE_MS = 2600;
const NEXT_CONFIRM_MS = 3000;

// The crowd number is deliberately simulated: it always shows a lively figure
// between 20k and 99k and re-rolls every few seconds.
const ONLINE_MIN = 20_001;
const ONLINE_MAX = 98_999;
const ONLINE_TICK_MIN_MS = 3000;
const ONLINE_TICK_MAX_MS = 6500;

const config = {
  verify: false,
  siteKey: null,
  // Absolute origin of the self-hosted WebSocket backend. Empty means "same
  // origin", which is what local development uses.
  wsBase: "",
  // Country hint from Vercel's edge (/api/geo). Cosmetic: the backend only
  // uses it when it has no trusted proxy header of its own.
  country: "",
  // Secondary backend origin, used when the primary keeps failing.
  wsFallback: "",
};

// Reconnect backoff after an unexpected socket close.
const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 20000;
// A browser can leave a WebSocket stuck in CONNECTING for a long time when the
// proxy never answers. Without this, the UI would sit on "Connecting…" forever.
const CONNECT_TIMEOUT_MS = 8000;
const RETRY_VISIBLE_AFTER = 2;
// Tried in order: the dynamic endpoint, then the CDN-hosted static copy.
const CONFIG_SOURCES = ["/api/config", "/config.json"];

const dom = {
  landing: document.getElementById("screen-landing"),
  donate: document.getElementById("screen-donate"),
  play: document.getElementById("screen-play"),
  chat: document.getElementById("screen-chat"),
  start: document.getElementById("start-button"),
  home: document.getElementById("home-button"),
  verifySlot: document.getElementById("verify-slot"),
  verifyWidget: document.getElementById("verify-widget"),
  verifyStatus: document.getElementById("verify-status"),
  verifyError: document.getElementById("verify-error"),
  verifyRetry: document.getElementById("verify-retry"),
  online: document.getElementById("online-count"),
  peerBanner: document.getElementById("peer-banner"),
  messages: document.getElementById("messages"),
  hint: document.getElementById("chat-hint"),
  hintText: document.getElementById("hint-text"),
  retry: document.getElementById("retry-button"),
  typing: document.getElementById("typing"),
  typingLabel: document.getElementById("typing-label"),
  composer: document.getElementById("composer"),
  input: document.getElementById("message-input"),
  send: document.getElementById("send-button"),
  next: document.getElementById("next-button"),
  nextLabel: document.getElementById("next-label"),
  gameButton: document.getElementById("game-button"),
  gameMenu: document.getElementById("game-menu"),
  gameBar: document.getElementById("game-bar"),
  matchPromo: document.getElementById("match-promo"),
};

let ticket = "";
let client = null;
let turnstileWidget = null;
let turnstilePromise = null;
let verifying = false;
// A game picked on /play (or /chat?game=…), started once the room arrives.
let preferredGame = "";

function setScreen(name) {
  dom.landing.hidden = name !== "landing";
  dom.donate.hidden = name !== "donate";
  if (dom.play) dom.play.hidden = name !== "play";
  dom.chat.hidden = name !== "chat";
  if (name !== "chat") setGameMenu(false);
  document.body.dataset.screen = name;
  document.title =
    name === "chat"
      ? "Chat — 4 strangers"
      : name === "donate"
        ? "Donate — 4 strangers"
        : name === "play"
          ? "Games — 4 strangers"
          : "4 strangers — anonymous group chat with strangers";
}

function isChatPath(pathname) {
  return pathname === "/chat" || pathname === "/chat.html";
}

function isPlayPath(pathname) {
  return pathname === "/play" || pathname === "/play.html";
}

function isDonatePath(pathname) {
  return pathname === "/donate" || pathname === "/donate.html";
}

function syncPath(pathname, replace = false) {
  if (window.location.pathname === pathname) return;
  if (replace) {
    window.history.replaceState({}, "", pathname);
  } else {
    window.history.pushState({}, "", pathname);
  }
}

function showLanding() {
  setScreen("landing");
  dom.verifySlot.hidden = true;
  dom.start.hidden = false;
  dom.verifyError.textContent = "";
  dom.verifyStatus.textContent = "";
  dom.verifyRetry.hidden = true;
}

function showDonate(push = true) {
  if (client) {
    client.destroy();
    client = null;
  }
  ticket = "";
  turnstileWidget = null;
  preferredGame = "";
  if (push) syncPath("/donate");
  setScreen("donate");
}

function showPlay(push = true) {
  if (client) {
    client.destroy();
    client = null;
  }
  ticket = "";
  turnstileWidget = null;
  preferredGame = "";
  if (push) syncPath("/play");
  setScreen("play");
}

const GAME_KINDS = ["ttt", "rps", "race", "charades"];

/**
 * "Start Playing": enter the normal chat room, then open the chosen game once
 * the room roster arrives. Verification still gates entry when it is enabled.
 */
function openGame(game) {
  if (!GAME_KINDS.includes(game)) return;
  preferredGame = game;

  if (config.verify && config.siteKey && !ticket) {
    showLanding();
    void beginVerification(false);
    return;
  }

  enterChat(true);
  const url = `/chat?game=${game}`;
  if (`${window.location.pathname}${window.location.search}` !== url) {
    window.history.replaceState({}, "", url);
  }
}

function enterChat(push = true) {
  if (push) syncPath("/chat");
  setScreen("chat");
  dom.verifySlot.hidden = true;
  dom.start.hidden = false;

  if (client) client.destroy();
  client = new ChatClient(ticket);
  client.start();
}

function leaveChat(push = true) {
  if (client) {
    client.destroy();
    client = null;
  }

  ticket = "";
  turnstileWidget = null;
  preferredGame = "";
  if (push) syncPath("/");
  showLanding();
}

function route() {
  if (isDonatePath(window.location.pathname)) {
    showDonate(false);
    return;
  }

  if (isPlayPath(window.location.pathname)) {
    showPlay(false);
    return;
  }

  if (isChatPath(window.location.pathname)) {
    const game = new URLSearchParams(window.location.search).get("game");
    preferredGame = GAME_KINDS.includes(game) ? game : "";

    if (config.verify && !ticket) {
      showLanding();
      beginVerification(true);
      return;
    }

    enterChat(false);
    return;
  }

  leaveChat(false);

  // With verification on, the landing page is the gate: render the
  // "Verify you are human" widget immediately instead of behind Start.
  if (config.verify && config.siteKey) {
    void beginVerification(true);
  }
}

function randomOnlineCount() {
  return (
    ONLINE_MIN + Math.floor(Math.random() * (ONLINE_MAX - ONLINE_MIN + 1))
  );
}

function flagFor(code) {
  if (!/^[A-Za-z]{2}$/.test(code)) return "🌍";
  const upper = code.toUpperCase();
  return String.fromCodePoint(
    0x1f1e6 + upper.charCodeAt(0) - 65,
    0x1f1e6 + upper.charCodeAt(1) - 65,
  );
}

/**
 * The flag emoji is not available on every OS (Windows shows the region
 * letters), so flags use a small PNG with an emoji fallback.
 */
function createFlagImage(code) {
  if (!/^[A-Za-z]{2}$/.test(code)) return null;

  const upper = code.toUpperCase();
  const image = document.createElement("img");
  image.className = "peer__flag";
  image.alt = "";
  image.loading = "lazy";
  image.decoding = "async";
  image.src = `https://flagcdn.com/w40/${upper.toLowerCase()}.png`;
  image.addEventListener(
    "error",
    () => {
      const fallback = document.createElement("span");
      fallback.className = "peer__flag-emoji";
      fallback.textContent = flagFor(upper);
      image.replaceWith(fallback);
    },
    { once: true },
  );

  return image;
}

/** Tiny DOM builder: element("div", "class", "text", childNode, …). */
function element(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(
      child instanceof Node ? child : document.createTextNode(String(child)),
    );
  }
  return node;
}

function memberFromMessage(value) {  if (!value || typeof value !== "object") return null;

  const id = typeof value.id === "string" ? value.id : "";
  if (!id) return null;

  return {
    id,
    code: typeof value.code === "string" ? value.code.toUpperCase() : "",
    name: typeof value.name === "string" ? value.name : "",
    handle:
      typeof value.handle === "string" && value.handle
        ? value.handle
        : "Guest",
  };
}

function buildRoomBanner(members, you) {
  const fragment = document.createDocumentFragment();
  const others = members.filter((member) => member.id !== you);

  if (others.length === 0) {
    fragment.append(document.createTextNode("Nobody else is here right now."));
    return fragment;
  }

  const lead = document.createElement("span");
  lead.className = "peer__lead";
  lead.textContent = `You + ${others.length} stranger${
    others.length === 1 ? "" : "s"
  }`;
  fragment.append(lead);

  for (const member of others) {
    const person = document.createElement("span");
    person.className = "peer__person";

    const flag = createFlagImage(member.code);
    if (flag) person.append(flag);

    person.append(document.createTextNode(member.handle));
    fragment.append(person);
  }

  const note = document.createElement("span");
  note.className = "peer__person";
  note.textContent = "· flags shuffled randomly for fun 🌍";
  fragment.append(note);

  return fragment;
}

class ChatClient {
  constructor(chatTicket) {
    this.ticket = chatTicket;
    this.ws = null;
    this.destroyed = false;

    this.status = "connecting";
    this.messages = [];
    this.messageId = 1;
    this.messagesVersion = 0;
    this.renderedMessagesVersion = -1;

    this.roomId = null;
    this.members = [];
    this.you = null;
    this.typingPeers = new Map();
    this.game = null;

    this.hint = "Looking for someone…";
    this.actionMode = "idle";
    this.onlineCount = null;
    this.live = false;
    this.nextConfirm = false;

    this.nextConfirmTimer = null;
    this.typingSent = false;
    this.lastTypingPingAt = 0;
    this.typingTimer = null;
    this.onlineTimer = null;

    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.connectTimer = null;
    this.failures = 0;
    this.endpointIndex = 0;
  }

  start() {
    this.startOnlineTicker();
    this.connect();
  }

  connect({ keepMessages = false } = {}) {
    if (this.destroyed) return;

    this.clearReconnectTimer();
    this.closeSocket();
    this.clearTimers();
    this.clearTypingPeers();
    this.typingSent = false;
    this.lastTypingPingAt = 0;
    this.resetRoomState();
    this.status = "connecting";
    this.actionMode = "idle";
    this.live = false;
    this.hint = this.connectionHint();
    this.nextConfirm = false;
    if (!keepMessages) {
      this.messages = [];
      this.messagesVersion += 1;
      this.renderedMessagesVersion = -1;
    }
    this.render();

    // The static frontend lives on Vercel; the realtime backend is a
    // separate origin advertised by /api/config (or config.json). Same origin
    // when wsUrl is "". A configured fallback takes over after failures.
    const base = this.endpointBase();
    const url = new URL("/ws", base);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    if (this.ticket) url.searchParams.set("ticket", this.ticket);

    let socket;
    try {
      socket = new WebSocket(url);
    } catch {
      this.failures += 1;
      this.status = "connecting";
      this.hint = this.connectionHint();
      this.render();
      this.scheduleReconnect();
      return;
    }

    this.ws = socket;
    this.clearConnectTimer();
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.ws !== socket) return;
      if (socket.readyState !== WebSocket.CONNECTING) return;
      // Abandon a handshake that the proxy never answered, then retry.
      this.socketDown(socket);
    }, CONNECT_TIMEOUT_MS);

    socket.addEventListener("open", () => {
      if (this.ws !== socket || this.destroyed) return;
      this.clearConnectTimer();
      this.reconnectAttempts = 0;
      this.failures = 0;
      this.status = "waiting";
      this.actionMode = "idle";
      this.hint = "Looking for someone…";
      this.render();
      this.send(config.country ? { t: "join", country: config.country } : { t: "join" });
    });

    socket.addEventListener("message", (event) => {
      if (this.ws !== socket || this.destroyed) return;
      if (typeof event.data !== "string") return;

      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }

      this.handleServerMessage(message);
    });

    socket.addEventListener("close", () => {
      if (this.ws !== socket || this.destroyed) return;
      this.socketDown(socket);
    });

    socket.addEventListener("error", () => {
      // The close event carries the useful state change.
    });
  }

  resetRoomState() {
    this.roomId = null;
    this.members = [];
    this.you = null;
    this.clearTypingPeers();
    this.game = null;
    this.renderGame();
  }

  reconnect() {
    this.messages = [];
    this.messagesVersion += 1;
    this.renderedMessagesVersion = -1;
    this.connect();
  }

  /**
   * Exponential backoff with jitter. The backend is a long-lived Node process,
   * so this exists for mobile network blips and backend restarts, not for a
   * serverless execution limit.
   */
  scheduleReconnect() {
    if (this.destroyed || this.reconnectTimer) return;

    const attempt = this.reconnectAttempts++;
    const delay =
      Math.min(RECONNECT_BASE_MS * 2 ** attempt, RECONNECT_MAX_MS) +
      Math.floor(Math.random() * 400);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.destroyed) return;
      this.connect({ keepMessages: true });
    }, delay);
  }

  clearReconnectTimer() {
    if (!this.reconnectTimer) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  clearConnectTimer() {
    if (!this.connectTimer) return;
    clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }

  /**
   * One path for "the socket is gone" (close event, failed constructor, or a
   * handshake the network never answered). Keeps the hint honest and always
   * schedules the retry.
   */
  socketDown(socket) {
    if (this.destroyed) return;
    if (socket && this.ws !== socket) return;

    this.ws = null;
    this.clearConnectTimer();
    this.failures += 1;
    // Alternate between the primary and the fallback backend every couple of
    // failures, so an outage on one host does not take the site down.
    if (this.failures >= RETRY_VISIBLE_AFTER) this.endpointIndex += 1;
    this.clearTimers();
    this.clearTypingPeers();
    this.typingSent = false;
    this.lastTypingPingAt = 0;
    this.resetRoomState();
    this.status = "connecting";
    this.actionMode = "idle";
    this.live = false;
    this.hint = this.connectionHint();
    this.render();
    this.scheduleReconnect();
  }

  /**
   * Origin of the backend for this attempt: the primary, or the configured
   * fallback after repeated failures.
   */
  endpointBase() {
    const primary = config.wsBase || window.location.origin;
    const fallback = config.wsFallback || "";
    const endpoints =
      fallback && fallback !== primary ? [primary, fallback] : [primary];
    return endpoints[this.endpointIndex % endpoints.length];
  }

  /**
   * Copy for the connection hint. Kept calm and technical: visitors were
   * reading the old "abandoned" joke as "the people in my room left me".
   */
  connectionHint() {
    if (this.failures === 0) return "Connecting…";
    return this.failures >= RETRY_VISIBLE_AFTER
      ? "Waking the chat server… retrying."
      : "Connection hiccup. Reconnecting…";
  }

  moveOn() {
    this.stopTypingPing();
    this.clearTypingPeers();
    this.resetRoomState();
    this.messages = [];
    this.messagesVersion += 1;
    this.renderedMessagesVersion = -1;
    this.actionMode = "idle";
    this.hint = "Looking for someone…";
    this.nextConfirm = false;

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.status = "waiting";
      this.live = false;
      this.send({ t: "next" });
    } else {
      this.connect();
      return;
    }

    this.render();
  }

  retry() {
    if (this.status === "busy") {
      this.moveOn();
      return;
    }

    this.clearReconnectTimer();
    this.failures = 0;
    this.messages = [];
    this.messagesVersion += 1;
    this.renderedMessagesVersion = -1;
    this.connect();
  }

  sendMessage(raw) {
    const text = String(raw).trim();
    if (
      !text ||
      !this.live ||
      !this.ws ||
      this.ws.readyState !== WebSocket.OPEN
    ) {
      return false;
    }

    const clipped = Array.from(text).slice(0, MAX_MESSAGE_LENGTH).join("");
    this.send({ t: "msg", m: clipped });
    this.pushMessage(clipped, "me", null);
    this.stopTypingPing();
    return true;
  }

  notifyInput(hasText) {
    if (!this.live) return;

    if (!hasText) {
      if (this.typingSent) this.stopTypingPing();
      return;
    }

    const now = Date.now();
    if (!this.typingSent || now - this.lastTypingPingAt >= TYPING_PING_MS) {
      this.typingSent = true;
      this.lastTypingPingAt = now;
      this.send({ t: "typing" });
    }

    if (this.typingTimer) clearTimeout(this.typingTimer);
    this.typingTimer = setTimeout(() => {
      this.typingSent = false;
      this.lastTypingPingAt = 0;
      this.typingTimer = null;
      this.send({ t: "stop" });
    }, TYPING_STOP_MS);
  }

  notifyBlur() {
    if (this.typingSent) this.stopTypingPing();
  }

  triggerNext() {
    if (this.actionDisabled() || this.actionMode === "idle") return;

    if (this.actionMode === "skip" && !this.nextConfirm) {
      this.nextConfirm = true;
      if (this.nextConfirmTimer) clearTimeout(this.nextConfirmTimer);
      this.nextConfirmTimer = setTimeout(() => {
        this.nextConfirm = false;
        this.nextConfirmTimer = null;
        this.render();
      }, NEXT_CONFIRM_MS);
      this.render();
      return;
    }

    this.nextConfirm = false;
    if (this.nextConfirmTimer) {
      clearTimeout(this.nextConfirmTimer);
      this.nextConfirmTimer = null;
    }
    dom.input.value = "";
    this.moveOn();
  }

  destroy() {
    this.destroyed = true;
    this.stopOnlineTicker();
    this.clearReconnectTimer();
    this.clearConnectTimer();
    this.clearTimers();
    this.clearTypingPeers();
    this.closeSocket();
  }

  handleServerMessage(message) {
    if (!message || typeof message !== "object" || typeof message.t !== "string") {
      return;
    }

    switch (message.t) {
      case "online":
        // The crowd number is simulated; the real socket count is ignored.
        break;

      case "country":
      case "peer-country":
        break;

      case "waiting":
        this.resetRoomState();
        this.status = "waiting";
        this.actionMode = "idle";
        this.hint = "Looking for someone…";
        this.live = false;
        this.nextConfirm = false;
        this.messages = [];
        this.messagesVersion += 1;
        this.renderedMessagesVersion = -1;
        this.clearTypingPeers();
        this.render();
        break;

      case "room": {
        const id = typeof message.id === "string" ? message.id : "";
        const members = Array.isArray(message.members)
          ? message.members
              .map((value) => memberFromMessage(value))
              .filter((value) => value !== null)
          : [];
        const you = typeof message.you === "string" ? message.you : null;
        const isNewRoom = Boolean(id) && id !== this.roomId;

        if (isNewRoom) {
          this.messages = [];
          this.messagesVersion += 1;
          this.renderedMessagesVersion = -1;
          this.clearTypingPeers();
        }

        this.roomId = id || this.roomId;
        this.members = members;
        this.you = you;
        this.nextConfirm = false;
        this.hideTyping();

        if (members.length <= 1) {
          this.status = "ended";
          this.actionMode = "next";
          this.live = false;
          this.hint = "";
        } else {
          this.status = "matched";
          this.actionMode = "skip";
          this.live = true;
          this.hint = "";
        }

        this.render();
        if (isNewRoom) dom.input.focus();

        // A game picked on /play opens as soon as the room exists.
        if (preferredGame && !this.game) {
          this.send({ t: "game", a: "start", game: preferredGame });
          preferredGame = "";
        }
        break;
      }

      case "msg": {
        if (typeof message.m !== "string") break;
        const from = typeof message.from === "string" ? message.from : "";
        const known =
          this.members.find((member) => member.id === from) ??
          (from
            ? {
                id: from,
                code:
                  typeof message.code === "string"
                    ? message.code.toUpperCase()
                    : "",
                name: typeof message.name === "string" ? message.name : "",
                handle:
                  typeof message.handle === "string" && message.handle
                    ? message.handle
                    : "Guest",
              }
            : null);
        this.clearTypingPeer(from);
        this.pushMessage(message.m, "them", known);
        break;
      }

      case "typing":
        if (this.live && typeof message.from === "string") {
          this.showTyping(message.from);
        }
        break;

      case "stop":
        if (typeof message.from === "string") {
          this.hideTyping(message.from);
        } else {
          this.hideTyping();
        }
        break;

      case "member-left": {
        const id = typeof message.id === "string" ? message.id : "";
        const known =
          this.members.find((member) => member.id === id) ??
          memberFromMessage(message) ?? {
            handle: "Someone",
            code: "",
          };

        this.members = this.members.filter((member) => member.id !== id);
        this.clearTypingPeer(id);
        this.pushSystem(`${known.handle} left the chat.`);

        if (this.members.length <= 1) {
          this.status = "ended";
          this.actionMode = "next";
          this.live = false;
          this.hint = "";
        }

        this.render();
        break;
      }

      case "busy":
        this.stopTypingPing();
        this.resetRoomState();
        this.status = "busy";
        this.actionMode = "idle";
        this.live = false;
        this.hint = "The server is full right now.";
        this.render();
        break;

      case "game":
        this.handleGameMessage(message);
        break;
    }
  }

  handleGameMessage(message) {
    if (message.a === "state" && message.view && typeof message.view === "object") {
      this.game = message.view;
      this.renderGame();
      return;
    }

    if (message.a === "stop") {
      this.game = null;
      this.renderGame();
      return;
    }

    if (message.a === "error" && typeof message.message === "string") {
      this.pushSystem(message.message);
    }
  }

  startGame(kind) {
    this.send({ t: "game", a: "start", game: kind });
  }

  pushMessage(text, kind, member) {
    this.messages.push({
      id: this.messageId++,
      text,
      kind,
      code: member?.code ?? "",
      handle: member?.handle ?? "",
      name: member?.name ?? "",
    });
    if (this.messages.length > MAX_MESSAGES) {
      this.messages = this.messages.slice(this.messages.length - MAX_MESSAGES);
    }
    this.messagesVersion += 1;
    this.render();
  }

  pushSystem(text) {
    this.messages.push({
      id: this.messageId++,
      text,
      kind: "end",
      code: "",
      handle: "",
      name: "",
    });
    if (this.messages.length > MAX_MESSAGES) {
      this.messages = this.messages.slice(this.messages.length - MAX_MESSAGES);
    }
    this.messagesVersion += 1;
    this.render();
  }

  startOnlineTicker() {
    this.stopOnlineTicker();

    const tick = () => {
      if (this.destroyed) return;

      this.onlineCount = randomOnlineCount();
      this.renderChrome();
      this.onlineTimer = setTimeout(
        tick,
        ONLINE_TICK_MIN_MS +
          Math.random() * (ONLINE_TICK_MAX_MS - ONLINE_TICK_MIN_MS),
      );
    };

    tick();
  }

  stopOnlineTicker() {
    if (this.onlineTimer) {
      clearTimeout(this.onlineTimer);
      this.onlineTimer = null;
    }
  }

  showTyping(from) {
    if (!from) return;

    const existing = this.typingPeers.get(from);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.typingPeers.delete(from);
      this.renderTyping();
    }, TYPING_HIDE_MS);

    this.typingPeers.set(from, timer);
    this.renderTyping();
  }

  hideTyping(from) {
    if (from) {
      this.clearTypingPeer(from);
    } else {
      this.clearTypingPeers();
    }
    this.renderTyping();
  }

  clearTypingPeer(from) {
    const timer = this.typingPeers.get(from);
    if (!timer) return;
    clearTimeout(timer);
    this.typingPeers.delete(from);
  }

  clearTypingPeers() {
    for (const timer of this.typingPeers.values()) clearTimeout(timer);
    this.typingPeers.clear();
    this.renderTyping();
  }

  renderTyping() {
    const count = this.typingPeers.size;
    dom.typing.classList.toggle("is-on", count > 0);

    if (count === 0) {
      dom.typingLabel.textContent = "Someone is typing";
      return;
    }

    if (count === 1) {
      const id = this.typingPeers.keys().next().value;
      const member = this.members.find((candidate) => candidate.id === id);
      dom.typingLabel.textContent = `${member?.handle ?? "Someone"} is typing`;
      return;
    }

    dom.typingLabel.textContent = `${count} people are typing`;
  }

  sendTyping(on) {
    this.send({ t: on ? "typing" : "stop" });
  }

  stopTypingPing() {
    this.typingSent = false;
    this.lastTypingPingAt = 0;
    if (this.typingTimer) {
      clearTimeout(this.typingTimer);
      this.typingTimer = null;
    }
    this.sendTyping(false);
  }

  send(payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify(payload));
    } catch {
      // The close handler will update the UI.
    }
  }

  actionDisabled() {
    return this.status === "closed" || this.status === "busy";
  }

  render() {
    this.renderChrome();
    this.renderMessages();
  }

  renderChrome() {
    dom.online.hidden = this.onlineCount === null;
    if (this.onlineCount !== null) {
      dom.online.textContent = `${this.onlineCount.toLocaleString()}+ online`;
    }

    const showBanner =
      this.status === "matched" &&
      this.members.filter((member) => member.id !== this.you).length > 0;
    dom.peerBanner.hidden = !showBanner;
    if (showBanner) {
      dom.peerBanner.replaceChildren(
        buildRoomBanner(this.members, this.you),
      );
    }

    const hasHint = Boolean(this.hint);
    dom.hint.hidden = !hasHint;
    dom.hint.classList.toggle(
      "hint--interactive",
      hasHint && this.actionDisabled(),
    );
    if (hasHint) dom.hintText.textContent = this.hint;

    const canRetry =
      this.status === "closed" ||
      this.status === "busy" ||
      this.failures >= RETRY_VISIBLE_AFTER;
    dom.retry.hidden = !canRetry;

    // Static sponsor card while the visitor is waiting for a room, and once
    // everyone else has left the room.
    if (dom.matchPromo) {
      dom.matchPromo.hidden = !(
        this.status === "waiting" || this.status === "ended"
      );
    }

    this.renderTyping();

    const disabled = this.actionDisabled() || this.actionMode === "idle";
    dom.next.disabled = disabled;
    dom.next.classList.toggle(
      "btn-next--confirm",
      this.actionMode === "skip" && this.nextConfirm,
    );

    if (this.actionMode === "skip" && this.nextConfirm) {
      dom.nextLabel.textContent = "Skip?";
    } else if (this.actionMode === "next") {
      dom.nextLabel.textContent = "Next";
    } else {
      dom.nextLabel.textContent = "Skip";
    }

    dom.input.disabled = !this.live;
    dom.send.disabled = !this.live;
  }

  renderMessages() {    if (this.renderedMessagesVersion === this.messagesVersion) return;

    const fragment = document.createDocumentFragment();
    for (const message of this.messages) {
      const node = document.createElement("div");
      node.className = `msg msg--${message.kind}`;

      if (
        message.kind === "them" &&
        (message.handle || message.name || message.code)
      ) {
        const meta = document.createElement("span");
        meta.className = "msg__meta";

        const flag = createFlagImage(message.code);
        if (flag) meta.append(flag);

        meta.append(
          document.createTextNode(
            message.handle || message.name || "Guest",
          ),
        );

        const text = document.createElement("span");
        text.className = "msg__text";
        text.textContent = message.text;

        node.append(meta, text);
      } else {
        node.textContent = message.text;
      }

      fragment.appendChild(node);
    }

    dom.messages.replaceChildren(fragment);
    dom.messages.scrollTop = dom.messages.scrollHeight;
    this.renderedMessagesVersion = this.messagesVersion;
  }

  clearTimers() {
    if (this.nextConfirmTimer) {
      clearTimeout(this.nextConfirmTimer);
      this.nextConfirmTimer = null;
    }
    if (this.typingTimer) {
      clearTimeout(this.typingTimer);
      this.typingTimer = null;
    }
    this.nextConfirm = false;
  }

  closeSocket() {
    if (!this.ws) return;

    const socket = this.ws;
    this.ws = null;
    try {
      socket.close();
    } catch {
      // Already closed.
    }
  }

  /* ------------------------------------------------------------------ games */

  gameButton(label, className, onClick, disabled = false) {
    const button = element(
      "button",
      `game-btn${className ? ` ${className}` : ""}`,
      label,
    );
    button.type = "button";
    button.disabled = disabled;
    if (!disabled) button.addEventListener("click", onClick);
    return button;
  }

  renderGame() {
    if (!dom.gameBar) return;
    const view = this.game;

    if (!view || !this.you) {
      dom.gameBar.hidden = true;
      dom.gameBar.replaceChildren();
      return;
    }

    dom.gameBar.hidden = false;
    const nodes = [];

    if (view.kind === "ttt") nodes.push(...this.renderTtt(view));
    else if (view.kind === "rps") nodes.push(...this.renderRps(view));
    else if (view.kind === "race") nodes.push(...this.renderRace(view));
    else if (view.kind === "charades") nodes.push(...this.renderCharades(view));

    dom.gameBar.replaceChildren(...nodes);
  }

  renderTtt(view) {
    const nodes = [];
    const players = Array.isArray(view.players) ? view.players : [];
    const matches = Array.isArray(view.matches) ? view.matches : [];
    const mine = players.find((player) => player.id === this.you);

    if (view.status !== "done" && players.length < 4) {
      if (!mine) {
        nodes.push(
          element(
            "div",
            "game-actions",
            this.gameButton("Join game", "game-btn--primary", () =>
              this.send({ t: "game", a: "join" }),
            ),
          ),
        );
      } else if (matches.length === 0) {
        nodes.push(element("p", "game-note", "Waiting for an opponent…"));
      }
    }

    for (const [index, match] of matches.entries()) {
      nodes.push(
        this.renderTttMatch(match, matches.length > 1 ? index + 1 : 0),
      );
    }

    const row = element("div", "game-actions");
    if (view.status === "done") {
      row.append(
        this.gameButton("Play again", "game-btn--primary", () =>
          this.startGame("ttt"),
        ),
      );
    }
    if (mine) {
      row.append(
        this.gameButton("Stop game", "game-btn--danger", () =>
          this.send({ t: "game", a: "stop" }),
        ),
      );
    }
    if (row.childNodes.length > 0) nodes.push(row);

    return nodes;
  }

  renderTttMatch(match, boardNumber) {
    const card = element("div", "game-card");
    const matchPlayers = Array.isArray(match.players) ? match.players : [];
    const marks = match.marks ?? {};
    const board = Array.isArray(match.board) ? match.board : Array(9).fill(null);
    const inMatch = matchPlayers.some((player) => player.id === this.you);

    const head = element("div", "game-card__head");
    const statusText =
      match.status === "playing"
        ? "in play"
        : match.reason === "Player left"
          ? "abandoned"
          : "finished";
    head.append(
      element("span", "game-card__title", "Tic-Tac-Toe"),
      element(
        "span",
        "game-card__meta",
        boardNumber ? `Board ${boardNumber} · ${statusText}` : statusText,
      ),
    );
    card.append(head);

    const duel = element("div", "game-duel");
    for (const [index, player] of matchPlayers.entries()) {
      if (index > 0) duel.append(element("span", "game-duel__vs", "vs"));
      const active = match.status === "playing" && match.turn === player.id;
      const side = element(
        "span",
        `game-duel__side${active ? " game-duel__side--active" : ""}`,
      );
      const flag = createFlagImage(player.code ?? "");
      if (flag) side.append(flag);
      side.append(
        element(
          "span",
          "game-duel__name",
          `${player.handle}${player.id === this.you ? " (you)" : ""}`,
        ),
      );
      duel.append(side);
    }
    card.append(duel);

    const grid = element("div", "ttt");
    for (let index = 0; index < 9; index += 1) {
      const mark = board[index] ?? "";
      const owner = mark
        ? matchPlayers.find((player) => marks[player.id] === mark)
        : null;
      const winning = Array.isArray(match.winningLine)
        ? match.winningLine.includes(index)
        : false;

      const cell = element(
        "button",
        `ttt__cell${winning ? " ttt__cell--win" : ""}${owner?.id === this.you ? " ttt__cell--mine" : ""}`,
      );
      cell.type = "button";

      if (owner) {
        const flag = createFlagImage(owner.code ?? "");
        if (flag) cell.append(flag);
        else cell.textContent = "🌍";
        cell.setAttribute("aria-label", owner.handle);
      } else {
        cell.textContent = "·";
        cell.setAttribute("aria-label", "empty");
      }

      const canPlay =
        match.status === "playing" &&
        inMatch &&
        match.turn === this.you &&
        !mark;
      cell.disabled = !canPlay;
      if (canPlay) {
        cell.addEventListener("click", () =>
          this.send({ t: "game", a: "move", index }),
        );
      }
      grid.append(cell);
    }
    card.append(grid);

    if (match.status === "playing") {
      const turn = matchPlayers.find((player) => player.id === match.turn);
      card.append(
        element(
          "p",
          "game-note",
          match.turn === this.you
            ? "Your turn."
            : `${turn?.handle ?? "They"}'s turn…`,
        ),
      );
    } else {
      const winner = matchPlayers.find((player) => player.id === match.winner);
      card.append(
        element(
          "p",
          "game-note",
          match.reason === "Player left"
            ? `${winner?.handle ?? "The other player"} wins — opponent left.`
            : winner
              ? `${winner.handle} wins!`
              : "It's a draw.",
        ),
      );
    }

    return card;
  }

  renderRace(view) {
    const card = element("div", "game-card");
    const players = Array.isArray(view.players) ? view.players : [];
    const scores = view.score ?? {};
    const rounds = view.rounds ?? 3;

    const head = element("div", "game-card__head");
    head.append(
      element("span", "game-card__title", "Typing Race"),
      element(
        "span",
        "game-card__meta",
        `Round ${Math.min(view.round ?? 1, rounds)}/${rounds}`,
      ),
    );
    card.append(head);

    card.append(element("blockquote", "race__phrase", view.phrase ?? ""));

    const duel = element("div", "game-duel");
    for (const player of players) {
      const side = element("span", "game-duel__side");
      const flag = createFlagImage(player.code ?? "");
      if (flag) side.append(flag);
      side.append(
        element("span", "game-duel__name", player.handle),
        element("span", "game-duel__score", String(scores[player.id] ?? 0)),
      );
      duel.append(side);
    }
    card.append(duel);

    if (view.revealed) {
      const winner = players.find((player) => player.id === view.roundWinner);
      card.append(
        element(
          "p",
          "game-note",
          winner ? `${winner.handle} typed it first!` : "Nobody made it in time.",
        ),
      );
    } else {
      card.append(
        element(
          "p",
          "game-note",
          "Type the sentence exactly in the chat box. First one wins the round.",
        ),
      );
    }

    const row = element("div", "game-actions");
    if (view.status === "done") {
      row.append(
        this.gameButton("Play again", "game-btn--primary", () =>
          this.startGame("race"),
        ),
      );
    }
    row.append(
      this.gameButton("Stop game", "game-btn--danger", () =>
        this.send({ t: "game", a: "stop" }),
      ),
    );
    card.append(row);

    return [card];
  }

  renderCharades(view) {
    const card = element("div", "game-card");
    const players = Array.isArray(view.players) ? view.players : [];
    const scores = view.score ?? {};
    const drawer = view.drawer;
    const isDrawer = drawer && drawer.id === this.you;
    const rounds = view.rounds ?? 3;

    const head = element("div", "game-card__head");
    head.append(
      element("span", "game-card__title", "Emoji Charades"),
      element(
        "span",
        "game-card__meta",
        `Round ${Math.min(view.round ?? 1, rounds)}/${rounds}`,
      ),
    );
    card.append(head);

    if (drawer) {
      card.append(
        element(
          "p",
          "game-note",
          isDrawer
            ? "You're drawing."
            : `${drawer.handle} is drawing${drawer.bot ? "" : ""}.`,
        ),
      );
    }

    if (isDrawer && view.word) {
      card.append(element("p", "charades__word", view.word));
      card.append(element("p", "game-note", "Act it out with emojis only."));
    } else if (view.revealed) {
      card.append(
        element("p", "charades__word", `It was “${view.answer ?? "?"}”`),
      );
    } else {
      card.append(element("p", "charades__mask", view.mask ?? ""));
      card.append(
        element(
          "p",
          "game-note",
          `Category: ${view.category ?? "?"} · guess in the chat`,
        ),
      );
    }

    if (view.revealed) {
      const solver = players.find((player) => player.id === view.solvedBy);
      card.append(
        element(
          "p",
          "game-note",
          solver ? `${solver.handle} got it!` : "Nobody got it.",
        ),
      );
    }

    const duel = element("div", "game-duel");
    for (const player of players) {
      duel.append(
        element(
          "span",
          "game-duel__side",
          element("span", "game-duel__name", player.handle),
          element("span", "game-duel__score", String(scores[player.id] ?? 0)),
        ),
      );
    }
    card.append(duel);

    const row = element("div", "game-actions");
    if (view.status === "done") {
      row.append(
        this.gameButton("Play again", "game-btn--primary", () =>
          this.startGame("charades"),
        ),
      );
    }
    row.append(
      this.gameButton("Stop game", "game-btn--danger", () =>
        this.send({ t: "game", a: "stop" }),
      ),
    );
    card.append(row);

    return [card];
  }

  renderRps(view) {
    const nodes = [];
    const players = Array.isArray(view.players) ? view.players : [];
    const score = view.score ?? {};
    const mine = players.find((player) => player.id === this.you);
    const emoji = { rock: "✊", paper: "✋", scissors: "✌️" };

    const card = element("div", "game-card");

    const head = element("div", "game-card__head");
    head.append(
      element("span", "game-card__title", "Rock Paper Scissors"),
      element("span", "game-card__meta", `Round ${view.round} · first to 2`),
    );
    card.append(head);

    const duel = element("div", "game-duel");
    for (const [index, player] of players.entries()) {
      if (index > 0) duel.append(element("span", "game-duel__vs", "vs"));
      const champion = (score[player.id] ?? 0) >= 2;
      const side = element(
        "span",
        `game-duel__side${champion ? " game-duel__side--active" : ""}`,
      );
      const flag = createFlagImage(player.code ?? "");
      if (flag) side.append(flag);
      side.append(
        element(
          "span",
          "game-duel__name",
          `${player.handle}${player.id === this.you ? " (you)" : ""}`,
        ),
      );
      side.append(
        element("span", "game-duel__score", String(score[player.id] ?? 0)),
      );
      duel.append(side);
    }
    card.append(duel);

    if (view.status === "waiting") {
      card.append(element("p", "game-note", "Waiting for an opponent…"));
      if (!mine) {
        card.append(
          this.gameButton("Join game", "game-btn--primary", () =>
            this.send({ t: "game", a: "join" }),
          ),
        );
      }
    }

    if (view.status === "playing" && !view.revealed) {
      const ready = Array.isArray(view.ready) ? view.ready : [];
      const picked = mine && ready.includes(this.you);

      if (mine && !picked) {
        const row = element("div", "rps__choices");
        for (const [choice, label] of [
          ["rock", "Rock"],
          ["paper", "Paper"],
          ["scissors", "Scissors"],
        ]) {
          row.append(
            this.gameButton(`${emoji[choice]} ${label}`, "rps__choice", () =>
              this.send({ t: "game", a: "pick", choice }),
            ),
          );
        }
        card.append(row);
      } else if (picked) {
        card.append(
          element("p", "game-note", "Choice locked. Waiting for the round…"),
        );
      }

      if (ready.length > 0) {
        const names = players
          .filter((player) => ready.includes(player.id))
          .map((player) => player.handle);
        card.append(element("p", "game-note", `Ready: ${names.join(", ")}`));
      }
    }

    if (view.revealed) {
      const picks = view.picks ?? {};
      const reveal = element("div", "rps__reveal");
      for (const player of players) {
        reveal.append(
          element(
            "div",
            "rps__reveal-side",
            element("span", "rps__emoji", emoji[picks[player.id]] ?? "?"),
            element("span", "game-note", player.handle),
          ),
        );
      }
      card.append(reveal);

      const roundWinner = players.find(
        (player) => player.id === view.roundWinner,
      );
      card.append(
        element(
          "p",
          "game-note",
          roundWinner
            ? `${roundWinner.handle} takes the round.`
            : "Tie. Nobody scores.",
        ),
      );
    }

    if (view.status === "done") {
      const champion = players.find((player) => player.id === view.winner);
      card.append(
        element(
          "p",
          "game-note",
          champion ? `${champion.handle} wins the match!` : "Match over.",
        ),
      );
    }

    const row = element("div", "game-actions");
    if (view.status === "done") {
      row.append(
        this.gameButton("Play again", "game-btn--primary", () =>
          this.startGame("rps"),
        ),
      );
    }
    if (mine) {
      row.append(
        this.gameButton("Stop game", "game-btn--danger", () =>
          this.send({ t: "game", a: "stop" }),
        ),
      );
    }
    if (row.childNodes.length > 0) card.append(row);

    nodes.push(card);
    return nodes;
  }
}

async function loadConfig() {
  // /api/config lives in an EdgeOne Cloud Function. When that function errors,
  // the page used to fall back to a same-origin socket that EdgeOne cannot
  // upgrade, so the chat looked permanently stuck. The static JSON file is
  // served by the CDN and survives a function outage.
  for (const source of CONFIG_SOURCES) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch(source, { cache: "no-store" });
        if (!response.ok) throw new Error(`config ${response.status}`);
        const body = await response.json();
        config.verify = body.verify === true;
        config.siteKey = typeof body.siteKey === "string" ? body.siteKey : null;
        config.wsBase =
          typeof body.wsUrl === "string" ? body.wsUrl.replace(/\/+$/, "") : "";
        config.wsFallback =
          typeof body.wsFallback === "string"
            ? body.wsFallback.replace(/\/+$/, "")
            : "";
        return;
      } catch {
        // Try again, then try the next source.
      }
    }
  }
}

function loadTurnstile() {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (turnstilePromise) return turnstilePromise;

  turnstilePromise = new Promise((resolve, reject) => {
    window.__on4StrangersTurnstileLoad = () => {
      delete window.__on4StrangersTurnstileLoad;
      if (window.turnstile) {
        resolve(window.turnstile);
      } else {
        turnstilePromise = null;
        reject(new Error("Turnstile failed to initialize."));
      }
    };

    const existing = document.querySelector(
      'script[data-fourstrangers-turnstile="true"]',
    );
    if (existing) existing.remove();

    const script = document.createElement("script");
    script.src =
      "https://challenges.cloudflare.com/turnstile/v0/api.js?onload=__on4StrangersTurnstileLoad&render=explicit";
    script.async = true;
    script.defer = true;
    script.dataset.fourstrangersTurnstile = "true";
    script.addEventListener("error", () => {
      delete window.__on4StrangersTurnstileLoad;
      turnstilePromise = null;
      reject(
        new Error(
          "Could not load verification widget. Please try again.",
        ),
      );
    });
    document.head.appendChild(script);
  });

  return turnstilePromise;
}

async function verifyToken(token) {
  verifying = true;
  dom.verifyStatus.textContent = "Verifying…";
  dom.verifyError.textContent = "";
  dom.verifyRetry.hidden = true;

  try {
    const response = await fetch(`${config.wsBase}/api/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) throw new Error("Verification failed. Please try again.");
    const body = await response.json();
    if (body.ok !== true || typeof body.ticket !== "string") {
      throw new Error("Verification failed. Please try again.");
    }

    ticket = body.ticket;
    verifying = false;
    dom.verifyStatus.textContent = "";
    enterChat(true);
  } catch (error) {
    verifying = false;
    dom.verifyStatus.textContent = "";
    dom.verifyError.textContent =
      error instanceof Error
        ? error.message
        : "Verification failed. Please try again.";
    dom.verifyRetry.hidden = false;
    if (turnstileWidget && window.turnstile) {
      try {
        window.turnstile.reset(turnstileWidget);
      } catch {
        // The widget may already be gone.
      }
    }
  }
}

async function beginVerification(autoStart) {
  if (!config.verify || !config.siteKey) {
    enterChat(true);
    return;
  }

  showLanding();
  dom.start.hidden = true;
  dom.verifySlot.hidden = false;
  dom.verifyStatus.textContent = "Loading verification…";
  dom.verifyError.textContent = "";
  dom.verifyRetry.hidden = true;

  if (!autoStart && turnstileWidget && window.turnstile) {
    try {
      window.turnstile.reset(turnstileWidget);
      dom.verifyStatus.textContent = "";
      return;
    } catch {
      turnstileWidget = null;
    }
  }

  try {
    const turnstile = await loadTurnstile();
    dom.verifyStatus.textContent = "";
    dom.verifyWidget.replaceChildren();
    turnstileWidget = turnstile.render(dom.verifyWidget, {
      sitekey: config.siteKey,
      action: "start_chat",
      theme: "light",
      callback: (token) => {
        void verifyToken(token);
      },
      "error-callback": () => {
        if (verifying) return;
        dom.verifyError.textContent =
          "Verification failed. Please try again.";
        dom.verifyRetry.hidden = false;
      },
      "expired-callback": () => {
        if (verifying) return;
        dom.verifyStatus.textContent =
          "Verification expired. Please verify again.";
      },
      "timeout-callback": () => {
        if (verifying) return;
        dom.verifyStatus.textContent =
          "Verification timed out. Please verify again.";
      },
    });
  } catch (error) {
    dom.verifyStatus.textContent = "";
    dom.verifyError.textContent =
      error instanceof Error
        ? error.message
        : "Could not load verification widget. Please try again.";
    dom.verifyRetry.hidden = false;
  }
}

dom.start.addEventListener("click", (event) => {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();

  if (config.verify && config.siteKey) {
    void beginVerification(false);
  } else {
    enterChat(true);
  }
});

document.querySelectorAll("[data-play-game]").forEach((card) => {
  card.addEventListener("click", () => {
    openGame(card.getAttribute("data-play-game"));
  });
});

document.querySelectorAll("[data-chat-link]").forEach((link) => {
  link.addEventListener("click", (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    enterChat(true);
  });
});

document.querySelectorAll("[data-play-link]").forEach((link) => {
  link.addEventListener("click", (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    showPlay(true);
  });
});

dom.verifyRetry.addEventListener("click", () => {
  void beginVerification(false);
});

dom.home.addEventListener("click", (event) => {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  leaveChat(true);
});

document.querySelectorAll("[data-donate-link]").forEach((link) => {
  link.addEventListener("click", (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    showDonate(true);
  });
});

document.querySelectorAll("[data-home-link]").forEach((link) => {
  link.addEventListener("click", (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    leaveChat(true);
  });
});

dom.composer.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!client) return;

  if (client.sendMessage(dom.input.value)) {
    dom.input.value = "";
    dom.input.focus();
  }
});

dom.input.addEventListener("input", () => {
  client?.notifyInput(dom.input.value.trim().length > 0);
});

dom.input.addEventListener("blur", () => {
  client?.notifyBlur();
});

dom.next.addEventListener("click", () => {
  client?.triggerNext();
});

dom.retry.addEventListener("click", () => {
  client?.retry();
});

function setGameMenu(open) {
  if (dom.gameMenu) dom.gameMenu.hidden = !open;
  dom.gameButton?.setAttribute("aria-expanded", String(open));
}

dom.gameButton?.addEventListener("click", () => {
  setGameMenu(dom.gameMenu?.hidden ?? true);
});

dom.gameMenu?.querySelectorAll("[data-game-start]").forEach((button) => {
  button.addEventListener("click", () => {
    const game = button.getAttribute("data-game-start");
    if (!game) return;
    client?.startGame(game);
    setGameMenu(false);
  });
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || event.repeat) return;
  if (dom.chat.hidden || !client) return;
  event.preventDefault();
  client.triggerNext();
});

window.addEventListener("popstate", route);

async function loadCountryHint() {
  // Vercel knows the visitor's country at the edge; the backend host does not.
  // Failures are silent - the backend falls back to a globe.
  try {
    const response = await fetch("/api/geo", { cache: "no-store" });
    if (!response.ok) return;
    const body = await response.json();
    const code = typeof body?.country === "string" ? body.country.toUpperCase() : "";
    if (/^[A-Z]{2}$/.test(code)) config.country = code;
  } catch {
    // Static hosts without the function simply get no hint.
  }
}

const AD_CLICK_COUNTER =
  "https://abacus.jasoncameron.dev/hit/4strangers/instchat-ad-clicks";

/** Count outbound InstChat clicks without delaying the click. */
function trackAdClick(event) {
  const target = event.target;
  const link =
    target instanceof Element
      ? target.closest('a[href^="https://instchat.me"]')
      : null;
  if (!link) return;
  fetch(AD_CLICK_COUNTER, { mode: "cors", keepalive: true }).catch(() => {});
}

async function loadAds() {
  // Direct sponsors only: images are hosted in public/ads, no third-party
  // pixels. An empty entry keeps the "your ad here" placeholder.
  try {
    const response = await fetch("/ads.json", { cache: "no-store" });
    if (!response.ok) return;

    const ads = await response.json();
    if (!ads || typeof ads !== "object") return;

    for (const [slot, ad] of Object.entries(ads)) {
      if (!ad || typeof ad.image !== "string" || !ad.image) continue;
      if (typeof ad.href !== "string" || !ad.href) continue;

      const container = document.querySelector(`[data-ad-slot="${slot}"]`);
      if (!container) continue;

      const link = document.createElement("a");
      link.className = `${container.className} sponsor-slot--filled`;
      link.href = ad.href;
      link.target = "_blank";
      link.rel = "noopener noreferrer sponsored";

      const image = document.createElement("img");
      image.className = "sponsor-slot__image";
      image.src = ad.image;
      image.alt = typeof ad.alt === "string" ? ad.alt : "";
      image.loading = "lazy";
      image.decoding = "async";

      const badge = document.createElement("span");
      badge.className = "sponsor-slot__badge";
      badge.textContent = "Ad";

      link.append(image, badge);
      container.replaceWith(link);
    }
  } catch {
    // No ads configured: the placeholders stay.
  }
}

async function boot() {
  document.addEventListener("click", trackAdClick, true);
  document.addEventListener("auxclick", trackAdClick, true);
  await loadConfig();
  await loadCountryHint();
  await loadAds();
  route();
}

void boot();
