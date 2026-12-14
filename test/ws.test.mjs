import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

const WS_BASE = process.env.WS_BASE ?? "ws://127.0.0.1:8787";
const HTTP_BASE = WS_BASE.replace(/^ws/, "http");

function connect(path) {
  return new Promise((resolve, reject) => {
    const ticket = process.env.WS_TICKET ?? "";
    const suffix =
      ticket && path === "/ws" ? `?ticket=${encodeURIComponent(ticket)}` : "";
    const ws = new WebSocket(`${WS_BASE}${path}${suffix}`);
    const messages = [];
    let opened = false;

    const closed = new Promise((resolveClose) => {
      ws.addEventListener("close", (event) => resolveClose(event), {
        once: true,
      });
    });

    function waitFor(predicate, timeoutMs = 8000, startIndex = 0) {
      const existing = messages.slice(startIndex).find(predicate);
      if (existing) return Promise.resolve(existing);

      return new Promise((resolveWait, rejectWait) => {
        const timer = setTimeout(() => {
          cleanup();
          rejectWait(
            new Error(
              `Timed out after ${timeoutMs}ms waiting on ${path}. Saw: ${JSON.stringify(
                messages,
              )}`,
            ),
          );
        }, timeoutMs);

        function cleanup() {
          clearTimeout(timer);
          ws.removeEventListener("message", onMessage);
        }

        function onMessage(event) {
          let message;
          try {
            message = JSON.parse(event.data);
          } catch {
            return;
          }
          if (predicate(message)) {
            cleanup();
            resolveWait(message);
          }
        }

        ws.addEventListener("message", onMessage);

        const late = messages.slice(startIndex).find(predicate);
        if (late) {
          cleanup();
          resolveWait(late);
        }
      });
    }

    ws.addEventListener("message", (event) => {
      try {
        messages.push(JSON.parse(event.data));
      } catch {
        // Ignore malformed frames rather than failing the client.
      }
    });

    ws.addEventListener(
      "open",
      () => {
        opened = true;
        const client = { ws, messages, waitFor, closed };
        openClients.add(client);
        resolve(client);
      },
      { once: true },
    );

    ws.addEventListener(
      "error",
      () => {
        if (!opened) reject(new Error(`WebSocket failed to open: ${path}`));
      },
      { once: true },
    );

    ws.addEventListener(
      "close",
      (event) => {
        if (!opened) {
          reject(
            new Error(
              `WebSocket closed before opening (code ${event.code}): ${path}`,
            ),
          );
        }
      },
      { once: true },
    );
  });
}

const openClients = new Set();

function closeQuietly(client, code = 1000, reason = "test done") {
  openClients.delete(client);
  try {
    client.ws.close(code, reason);
  } catch {
    // Already closed.
  }
}

function closeEverything() {
  for (const client of openClients) closeQuietly(client);
}

async function main() {
  console.log("1. health check");
  const healthResponse = await fetch(`${HTTP_BASE}/api/health`);
  assert.equal(healthResponse.status, 200);
  const health = await healthResponse.json();
  assert.equal(health.ok, true);
  assert.equal(health.service, "4strangers");
  assert.equal(health.roomSize, 4);

  console.log("2. config and verification endpoints");
  const configResponse = await fetch(`${HTTP_BASE}/api/config`);
  assert.equal(configResponse.status, 200);
  const config = await configResponse.json();
  assert.equal(typeof config.verify, "boolean");

  if (config.verify === false) {
    const verifyResponse = await fetch(`${HTTP_BASE}/api/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "not-needed-in-dev" }),
    });
    assert.equal(verifyResponse.status, 200);
    const verify = await verifyResponse.json();
    assert.equal(verify.ok, true);
    assert.equal(verify.ticket, "");
  } else {
    assert.equal(typeof config.siteKey, "string");
    assert.ok(config.siteKey.length > 0, "site key should be advertised");

    const badVerify = await fetch(`${HTTP_BASE}/api/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "invalid-test-token" }),
    });
    assert.equal(badVerify.status, 403);
  }

  if (config.verify === true && !process.env.WS_TICKET) {
    // A live Turnstile token cannot be minted by a headless test. The socket
    // steps are covered by running this test against a local server without
    // keys (or by passing a fresh WS_TICKET obtained from the browser flow).
    console.log(
      "3. verification enabled and no WS_TICKET supplied — skipping live socket steps",
    );
    const plain = await fetch(`${HTTP_BASE}/ws`);
    assert.equal(plain.status, 426);
    console.log(
      `\nPASS (HTTP endpoints + upgrade check; socket steps skipped — verification on).`,
    );
    return;
  }

  console.log("3. four strangers connect and join the line");
  const clients = [await connect("/ws"), await connect("/ws")];
  clients.push(await connect("/ws"), await connect("/ws"));

  for (const client of clients) {
    const country = await client.waitFor((message) => message.t === "country");
    assert.equal(typeof country.code, "string");
    assert.equal(typeof country.name, "string");
  }

  const firstWaitingIndex = clients[0].messages.length;
  clients[0].ws.send(JSON.stringify({ t: "join" }));
  await clients[0].waitFor(
    (message) => message.t === "waiting",
    8000,
    firstWaitingIndex,
  );

  const joinIndexes = clients.map((client) => client.messages.length);
  for (const client of clients.slice(1)) {
    client.ws.send(JSON.stringify({ t: "join" }));
  }

  console.log("4. all four are placed in one room");
  const rooms = await Promise.all(
    clients.map((client) =>
      client.waitFor((message) => message.t === "room", 12000),
    ),
  );

  for (const room of rooms) {
    assert.equal(room.members.length, 4);
    assert.equal(new Set(room.members.map((member) => member.id)).size, 4);
    assert.ok(room.members.some((member) => member.id === room.you));
    for (const member of room.members) {
      assert.equal(typeof member.handle, "string");
      assert.ok(member.handle.length > 0);
    }
  }

  const roomIds = rooms.map((room) => [...room.members].map((m) => m.id).sort());
  assert.deepEqual(roomIds[1], roomIds[0]);
  assert.deepEqual(roomIds[2], roomIds[0]);
  assert.deepEqual(roomIds[3], roomIds[0]);

  const me = rooms[0].you;

  console.log("5. message relay");
  const marker = `hello-strangers-${Date.now().toString(36)}`;
  const relayIndexes = clients.map((client) => client.messages.length);
  clients[0].ws.send(JSON.stringify({ t: "msg", m: marker }));

  const delivered = await Promise.all(
    clients.slice(1).map((client, index) =>
      client.waitFor(
        (message) => message.t === "msg" && message.m === marker,
        8000,
        relayIndexes[index + 1],
      ),
    ),
  );
  for (const message of delivered) {
    assert.equal(message.from, me);
    assert.equal(typeof message.handle, "string");
    assert.ok(message.handle.length > 0);
  }

  console.log("6. typing relay");
  const typingIndexes = clients.map((client) => client.messages.length);
  clients[0].ws.send(JSON.stringify({ t: "typing" }));
  await Promise.all(
    clients.slice(1).map((client, index) =>
      client.waitFor(
        (message) => message.t === "typing" && message.from === me,
        8000,
        typingIndexes[index + 1],
      ),
    ),
  );
  clients[0].ws.send(JSON.stringify({ t: "stop" }));
  await Promise.all(
    clients.slice(1).map((client, index) =>
      client.waitFor(
        (message) => message.t === "stop" && message.from === me,
        8000,
        typingIndexes[index + 1],
      ),
    ),
  );

  console.log("7. games: tic-tac-toe and rock-paper-scissors");
  const tttIndex = clients.map((client) => client.messages.length);
  clients[0].ws.send(JSON.stringify({ t: "game", a: "start", game: "ttt" }));
  await clients[1].waitFor(
    (message) =>
      message.t === "game" &&
      message.view?.kind === "ttt" &&
      message.view.status === "waiting",
    8000,
    tttIndex[1],
  );

  clients[1].ws.send(JSON.stringify({ t: "game", a: "join" }));
  const tttPlaying = await clients[0].waitFor(
    (message) =>
      message.t === "game" &&
      message.view?.kind === "ttt" &&
      Array.isArray(message.view.matches) &&
      message.view.matches.length === 1,
    8000,
    tttIndex[0],
  );
  assert.equal(tttPlaying.view.players.length, 2);

  const tttMatch = tttPlaying.view.matches[0];
  assert.equal(tttMatch.players.length, 2);
  assert.equal(tttMatch.board.filter(Boolean).length, 0);

  // Marks are assigned randomly, so whichever client holds X moves first.
  const xSeat = tttMatch.players.find(
    (player) => tttMatch.marks[player.id] === "X",
  );
  const oSeat = tttMatch.players.find(
    (player) => tttMatch.marks[player.id] === "O",
  );
  const xClient = xSeat.id === me ? clients[0] : clients[1];
  const oClient = oSeat.id === me ? clients[0] : clients[1];

  const oIndex = oClient.messages.length;
  xClient.ws.send(JSON.stringify({ t: "game", a: "move", index: 0 }));
  await oClient.waitFor(
    (message) =>
      message.t === "game" && message.view?.matches?.[0]?.board?.[0] === "X",
    8000,
    oIndex,
  );

  const xIndex = xClient.messages.length;
  oClient.ws.send(JSON.stringify({ t: "game", a: "move", index: 4 }));
  await xClient.waitFor(
    (message) =>
      message.t === "game" && message.view?.matches?.[0]?.board?.[4] === "O",
    8000,
    xIndex,
  );

  const tttStopIndex = oClient.messages.length;
  xClient.ws.send(JSON.stringify({ t: "game", a: "stop" }));
  await oClient.waitFor(
    (message) => message.t === "game" && message.a === "stop",
    8000,
    tttStopIndex,
  );

  const rpsIndex = clients.map((client) => client.messages.length);
  clients[0].ws.send(JSON.stringify({ t: "game", a: "start", game: "rps" }));
  await clients[1].waitFor(
    (message) =>
      message.t === "game" &&
      message.view?.kind === "rps" &&
      message.view.status === "waiting",
    8000,
    rpsIndex[1],
  );

  clients[1].ws.send(JSON.stringify({ t: "game", a: "join" }));
  await clients[0].waitFor(
    (message) =>
      message.t === "game" &&
      message.view?.kind === "rps" &&
      message.view.status === "playing",
    8000,
    rpsIndex[0],
  );

  clients[0].ws.send(JSON.stringify({ t: "game", a: "pick", choice: "rock" }));
  clients[1].ws.send(JSON.stringify({ t: "game", a: "pick", choice: "scissors" }));
  const rpsReveal = await clients[0].waitFor(
    (message) =>
      message.t === "game" &&
      message.view?.kind === "rps" &&
      message.view.revealed === true,
    8000,
    rpsIndex[0],
  );
  assert.equal(rpsReveal.view.picks[me], "rock");
  assert.equal(rpsReveal.view.roundWinner, me);

  clients[0].ws.send(JSON.stringify({ t: "game", a: "stop" }));
  await clients[1].waitFor(
    (message) => message.t === "game" && message.a === "stop",
    8000,
    rpsIndex[1],
  );

  console.log("8. Next removes the clicker and keeps the room going");
  const leaveIndexes = clients.map((client) => client.messages.length);
  clients[0].ws.send(JSON.stringify({ t: "next" }));

  await Promise.all(
    clients.slice(1).map((client, index) =>
      client.waitFor(
        (message) => message.t === "member-left" && message.id === me,
        8000,
        leaveIndexes[index + 1],
      ),
    ),
  );
  await clients[0].waitFor(
    (message) => message.t === "waiting",
    8000,
    leaveIndexes[0],
  );

  const shrunken = await Promise.all(
    clients.slice(1).map((client, index) =>
      client.waitFor(
        (message) =>
          message.t === "room" &&
          message.members.length === 3 &&
          !message.members.some((member) => member.id === me),
        8000,
        leaveIndexes[index + 1],
      ),
    ),
  );
  for (const room of shrunken) assert.equal(room.members.length, 3);

  console.log("9. a solo visitor gets a bot-filled room after the gather pause");
  const soloIndex = clients[0].messages.length;
  const soloRoom = await clients[0].waitFor(
    (message) => message.t === "room",
    15000,
    soloIndex,
  );
  assert.equal(soloRoom.members.length, 4);
  assert.equal(soloRoom.you, me);
  const botIds = soloRoom.members
    .map((member) => member.id)
    .filter((id) => id !== me);
  assert.equal(
    botIds.length,
    3,
    "the solo room should have three seats besides you",
  );

  // The other seats must actually speak, and in a solo room the bots talk
  // to *each other*, not just at you: require several bot messages from at
  // least two different bots, with a bot answering a different bot.
  const botMessages = () =>
    clients[0].messages
      .slice(soloIndex)
      .filter((message) => message.t === "msg" && botIds.includes(message.from));

  const greetDeadline = Date.now() + 30_000;
  let speakers = new Set();
  let consecutivePair = false;
  while (Date.now() < greetDeadline) {
    const seen = botMessages();
    speakers = new Set(seen.map((message) => message.from));
    consecutivePair = seen.some(
      (message, index) =>
        index > 0 && seen[index - 1].from !== message.from,
    );
    if (speakers.size >= 2 && seen.length >= 5 && consecutivePair) break;
    await delay(250);
  }
  assert.ok(
    speakers.size >= 2,
    `expected at least two bots to speak in the solo room, saw ${speakers.size}`,
  );
  assert.ok(
    botMessages().length >= 5,
    `expected greetings plus bot-to-bot conversation, saw ${botMessages().length} bot messages`,
  );

  // Bots must never repeat themselves: every bot line in the room is unique.
  const botTexts = botMessages().map((message) => message.m);
  assert.equal(
    new Set(botTexts).size,
    botTexts.length,
    `bot lines repeated: ${JSON.stringify(botTexts)}`,
  );

  // A bot must eventually answer a real message. Solo bots sometimes ignore
  // you and keep talking to each other, but never twice in a row, so three
  // attempts are guaranteed to get an answer by the third.
  let replied = false;
  for (let attempt = 0; attempt < 3 && !replied; attempt += 1) {
    const replyIndex = clients[0].messages.length;
    clients[0].ws.send(
      JSON.stringify({ t: "msg", m: `anyone there? ${attempt}` }),
    );
    try {
      await clients[0].waitFor(
        (message) => message.t === "msg" && botIds.includes(message.from),
        8000,
        replyIndex,
      );
      replied = true;
    } catch {
      // The bots may have ignored this one and kept chatting; try again.
    }
  }
  assert.ok(replied, "a bot should reply to a real message in a solo room");

  console.log("10. a disconnect notifies everyone else in the room");
  const second = rooms[1].you;
  const closeIndexes = clients.map((client) => client.messages.length);
  clients[1].ws.close(1000, "tab closed");
  await Promise.all(
    [clients[2], clients[3]].map((client, index) =>
      client.waitFor(
        (message) => message.t === "member-left" && message.id === second,
        8000,
        closeIndexes[index + 2],
      ),
    ),
  );

  console.log("11. upgrade is required on /ws");
  const plain = await fetch(`${HTTP_BASE}/ws`);
  assert.equal(plain.status, 426);

  console.log("12. clean up");
  for (const client of clients) closeQuietly(client);
  await delay(250);

  console.log(
    `\nPASS — four-person room, relay, typing, Next, bots, and disconnect.`,
  );
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("\nFAIL:", error);
    closeEverything();
    process.exit(1);
  });
