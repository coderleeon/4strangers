import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import {
  ROOM_SIZE,
  closeSocket,
  countryInfoFromCode,
  createTicket,
  isAllowedOrigin,
  isWebSocketUpgrade,
  jsonError,
  jsonResponse,
  normalizeMessage,
  parseClientMessage,
  replyToClose,
  sendJson,
  verifyTicket,
  type MemberAttachment,
  type RoomMember,
} from "./protocol";

/** How long a solo visitor waits for more real people before bots join. */
const GATHER_MS = 3_200;

/** Solo bot-to-bot banter never lasts longer than this. */
const BOT_ROOM_LIMIT_MS = 60_000;

/**
 * Bot countries (191 codes). India and all of its neighbours are included:
 * PK, BD, NP, LK, BT, MV and AF, plus MM.
 */
const BOT_COUNTRIES = [
  "US", "GB", "CA", "AU", "NZ", "IE", "DE", "FR", "ES", "IT",
  "PT", "NL", "BE", "CH", "AT", "SE", "NO", "DK", "FI", "IS",
  "PL", "CZ", "SK", "HU", "RO", "BG", "HR", "RS", "BA", "ME",
  "AL", "MK", "SI", "LT", "LV", "EE", "GR", "TR", "CY", "MT",
  "LU", "MC", "AD", "LI", "SM", "VA", "GI", "JE", "GG", "IM",
  "RU", "UA", "BY", "MD", "GE", "AM", "AZ", "KZ", "UZ", "TM",
  "KG", "TJ", "AF", "PK", "IN", "BD", "NP", "LK", "BT", "MV",
  "MM", "TH", "LA", "KH", "VN", "MY", "SG", "ID", "PH", "BN",
  "CN", "TW", "HK", "MO", "JP", "KR", "KP", "MN",
  "SA", "AE", "QA", "KW", "OM", "BH", "JO", "LB", "IL", "PS",
  "IQ", "IR", "SY", "YE", "EG", "LY", "TN", "DZ", "MA", "SD",
  "SS", "ET", "ER", "KE", "TZ", "UG", "RW", "BI", "SO", "DJ",
  "NG", "GH", "CI", "SN", "ML", "BF", "NE", "TD", "CM", "CD",
  "CG", "AO", "MZ", "ZM", "ZW", "BW", "NA", "ZA", "LS", "SZ",
  "MG", "MU", "SC", "KM", "MR", "GN", "GW", "SL", "LR", "BJ",
  "TG", "GA", "GQ", "ST", "CV", "WS", "FJ", "PG", "SB", "VU",
  "TO", "KI", "FM", "MH", "PW", "NR", "TV",
  "MX", "GT", "BZ", "HN", "SV", "NI", "CR", "PA", "CU", "DO",
  "JM", "TT", "BS", "BB", "GY", "SR",
  "CO", "VE", "EC", "PE", "BR", "BO", "PY", "CL", "AR", "UY",
];

type BotLineKind =
  | "greeting"
  | "opener"
  | "respond"
  | "react"
  | "reply"
  | "questionReply"
  | "goodbye";

/**
 * Bot lines are *templates* with slots ({other}, {topic}, {activity},
 * {food}, {emoji}, {daypart}), never fixed strings: combining template ×
 * slots × ending yields thousands of distinct lines per kind, and the lobby
 * additionally refuses to reuse any line it has already sent (see
 * pickBotLine), so a bot never says the exact same thing twice.
 */
const BOT_TOPICS = [
  "monday mornings", "pineapple on pizza", "the snooze button",
  "cold pizza for breakfast", "small talk", "group chats going quiet",
  "blanket weather", "midnight snacks", "sunday scaries", "reply-all emails",
  "cold showers", "warm pillows", "the last slice", "phone battery at 3%",
  "autoplay on streaming apps", "rewatching comfort shows", "doing dishes at 1am",
  "rainy day naps", "window seats", "aisle seats", "texting thumbs",
  "voice notes over calls", "leftovers for dinner", "street food at midnight",
  "gym in january", "summer heatwaves", "winter mornings", "monday energy",
  "friday eve", "the friend who never replies", "leave-on-read people",
  "early bird people", "night owls", "desk plants", "messy desks",
  "chaotic playlists", "one-song loops", "karaoke classics", "board game night",
  "movie plot twists", "series finales", "browser tabs nobody closes",
  "screenshots as memory", "cold weather", "hot showers", "loud cafés",
  "quiet corners", "last-minute plans", "overpacking for trips",
];

const BOT_FOODS = [
  "pineapple pizza", "midnight noodles", "gas station chips", "cold biryani",
  "leftover pasta", "cheese omelettes", "spicy ramen", "buttered toast",
  "fries with extra salt", "street tacos", "sushi burritos",
  "peanut butter by the spoon", "cereal at 2am", "day-old cake", "hot chai",
  "iced coffee number three", "mango sticky rice", "cheesy garlic bread",
  "pancakes for dinner", "pickles on burgers", "breakfast at midnight",
  "anything with extra cheese", "fries dipped in milkshake", "toast crusts",
];

const BOT_ACTIVITIES = [
  "doomscrolling", "rewatching old shows", "avoiding emails",
  "making my third tea", "procrastinating loudly", "staring at the ceiling",
  "watering a plant I forgot existed", "organizing screenshots",
  "listening to a song on loop", "typing and deleting messages",
  "refilling my water bottle", "pretending to study", "planning a trip I won't take",
  "cleaning one drawer only", "watching rain from the window", "hunting for snacks",
  "folding laundry slowly", "learning nothing on the internet", "sorting playlists",
  "racing the snooze button", "rehearsing a text I'll never send",
  "window shopping online", "making a list of lists", "judging my own cooking",
  "charging my phone for the fifth time", "hiding from chores", "counting ceiling cracks",
  "negotiating with my alarm clock",
];

const BOT_EMOJIS = ["😂", "👀", "👋", "💀", "🙌", "✌️", "🔥", "🫡"];

const BOT_DAYPARTS = ["morning", "afternoon", "evening", "night"];

const BOT_ENDINGS = [
  "", "", "", "!", "!", "...", " 👋", " 😂", " 👀", " ✨", " lol", " tbh", " ngl",
];

/** Endings that stay natural after a non-English line. */
const BOT_NATIVE_ENDINGS = ["", "", "", "!", "!!", "...", " 👋", " 😂", " 👀", " ✨"];

/** Appended only if a kind's combinations ever run dry, to stay unique. */
const BOT_FALLBACK_TAILS = [
  " fr", " tbh", " ngl", " lol", " honestly", " 👀", " ✨", " 💯", " 🫡",
  " just saying", " real talk", " no offense", " say less", " mood",
  " facts", " period", " today especially", " no notes",
];

const BOT_LINES: Record<BotLineKind, string[]> = {
  greeting: [
    "hi {other}",
    "hey {other}",
    "hello {other}",
    "yo {other}, what's up",
    "hii {other}",
    "hey there {other}",
    "good {daypart} {other}",
    "{daypart} from my side, hi {other}",
    "evening {other}, wherever you are",
    "hi {other}, currently {activity}",
    "hey {other} — {activity} rn, hi",
    "{other} still awake?",
    "anyone else {activity} right now",
    "dropping in while {activity}",
    "hi hi {other}, long time no stranger",
    "helloo {other}, joining mid-{activity}",
  ],
  opener: [
    "anyone else {activity} rn",
    "where is {other} from?",
    "what time is it over there {other}",
    "hot take: {topic} is elite, fight me",
    "unpopular opinion: {topic} is deeply underrated",
    "what's everyone's take on {topic}",
    "quick poll {other}: {topic}, yay or nay",
    "{food} — yes or absolutely yes",
    "best {food} combo ever, go",
    "who else is {activity} instead of doing the sensible thing",
    "{topic} truthers, where you at",
    "lowkey obsessed with {topic} lately",
    "say something interesting {other}",
    "quiet in here... {topic} talk anyone?",
    "hello?? is this room alive {other}",
    "what song is on repeat for you {other}",
    "weekend already please, {activity} is getting old",
    "be honest {other}: {topic} or nah",
    "rating {topic} out of ten, {other}, go",
    "anyone actually awake or are we all {activity}",
    "new topic: {food} supremacy, argue",
    "confession hour: I am currently {activity}",
    "what's the best way to waste an evening, besides {activity}",
    "{other} first: {topic} — elite or overrated",
    "tiny thought: {topic} fixes everything",
    "someone say a hot take about {topic}",
    "currently {activity}. anyone {topic}-pilled too?",
    "{food} at this hour: elite behavior or crime",
  ],
  respond: [
    "haha {handle} true",
    "wait {handle} has a point",
    "{handle} fr",
    "nah {handle}, respectfully disagree",
    "oh {handle} is cooking now",
    "hard agree {handle}, no notes",
    "{handle} gets it immediately",
    "lol no way {handle}",
    "okay {handle} might be right tbh",
    "{handle} said what we were all thinking",
    "imagine arguing with {handle} on {topic}",
    "{handle} on {topic} is so real",
    "this. {handle} wins the room",
    "wait wait, {handle} actually nailed {topic}",
    "{handle} speaking facts about {topic}",
    "true true",
    "hmm fair point",
    "yeah actually same",
    "i was just thinking that",
    "same energy lol",
    "100% agree",
    "couldn't agree more",
    "strong agree over here",
    "hmm... actually yeah",
    "okay that's valid",
    "you're not wrong though",
    "wait, that's actually genius",
    "imagine being {activity} and missing this take",
  ],
  react: [
    "{emoji}",
    "lol {emoji}",
    "haha {emoji}",
    "wait really {emoji}",
    "no way {emoji}",
    "omg {emoji}",
    "💀 {emoji}",
    "classic {emoji}",
    "fr {emoji}",
    "okay {emoji}",
  ],
  reply: [
    "hey welcome in",
    "finally someone talks lol",
    "oh hi! yes, tell me more",
    "say more, I'm listening",
    "haha nice, what about you",
    "yeah same honestly",
    "fr though, been {activity} all day",
    "real. {activity} is my whole personality rn",
    "oh nice — {topic} energy",
    "valid. very valid",
    "idk honestly, what do you think",
    "same here, quiet room till now",
    "what's your take on {topic}",
    "good point tbh",
    "lol fair enough",
    "haha true",
    "yeah nah you're right",
    "honestly same",
    "wait that's a point",
    "real talk, same",
    "mood honestly",
    "big agree",
    "finally, a thought in this room",
    "oh it's you. hi. say more",
    "been {activity}, needed this energy",
  ],
  questionReply: [
    "no idea haha",
    "maybe? what do you think",
    "honestly not sure tbh",
    "could go either way",
    "good question honestly",
    "i wish I knew lol",
    "50/50 honestly",
    "depends on the day tbh",
    "not a clue, but intrigued",
    "hmm, ask me in an hour",
    "genuinely no idea",
    "maybe, maybe not",
  ],
  goodbye: [
    "gtg {other}, this was fun",
    "gotta bounce, bye all",
    "my battery is dying lol bye",
    "leaving chat, bye everyone",
    "ttyl {other}",
    "okay gotta run, bye",
    "signing off — been {activity} too long",
    "vanishing now, take care {other}",
    "last message from me, bye {other}",
    "logging off, this room was elite",
    "bye bye {other}, stay strange",
    "gotta go be a person now, bye",
    "my {activity} era found me, gtg {other}",
  ],
};

/**
 * A bot sometimes speaks the language of its country (roughly one line in
 * three, greetings a bit more often) and English the rest of the time.
 * Missing kinds fall back to English.
 */
const BOT_LANGUAGE_PACKS: Partial<Record<string, Partial<Record<BotLineKind, string[]>>>> = {
  es: {
    greeting: ["hola", "holaaa", "buenas", "hola, ¿qué tal?", "hey hola"],
    opener: ["¿alguien más aburrido?", "¿de dónde son?", "¿qué hora es para ustedes?", "¿cuál es su comida favorita?", "¿alguien escuchando música?"],
    respond: ["jaja @{handle} total", "@{handle} tiene un punto 👀", "sí @{handle}, literal", "no puede ser @{handle} 😂", "de acuerdo con @{handle}", "totalmente"],
    react: ["😂", "jaja sí", "no manches", "👀"],
    reply: ["holaa 👋", "jaja sí", "exacto", "¿y tú?", "qué onda"],
    questionReply: ["ni idea jaja", "tal vez", "¿qué crees?", "no sé la verdad"],
    goodbye: ["me voy, ¡chao! 👋", "tengo que irme, ¡bye!", "se me acabó la batería, chao"],
  },
  fr: {
    greeting: ["salut", "bonjour", "coucou", "salut salut", "eh bonjour"],
    opener: ["quelqu'un d'autre s'ennuie ?", "vous êtes d'où ?", "il est quelle heure chez vous ?", "pizza ananas, débat ?", "quelqu'un écoute de la musique ?"],
    respond: ["mdr @{handle} vrai", "@{handle} a un point 👀", "oui @{handle}, littéralement", "non mais @{handle} 😂", "d'accord avec @{handle}"],
    react: ["😂", "mdr oui", "sérieux ?", "👀"],
    reply: ["salut 👋", "ah oui", "exactement", "et toi ?", "hmm intéressant"],
    questionReply: ["aucune idée haha", "peut-être ?", "t'en penses quoi ?", "pas sûr honnêtement"],
    goodbye: ["je dois partir, salut ! 👋", "à plus !", "ma batterie meurt, bye"],
  },
  de: {
    greeting: ["hallo", "hey zusammen", "hi hi", "servus", "guten Abend"],
    opener: ["langweilt sich noch jemand?", "woher kommt ihr?", "wie spät ist es bei euch?", "Pizza mit Ananas, ja oder nein?", "läuft bei jemandem Musik?"],
    respond: ["haha @{handle} stimmt", "@{handle} hat einen Punkt 👀", "ja @{handle}, wirklich", "nein @{handle} 😂", "bin bei @{handle}"],
    react: ["😂", "ja wirklich", "krass", "👀"],
    reply: ["hallo 👋", "ja voll", "genau", "und du?", "interessant"],
    questionReply: ["keine Ahnung haha", "vielleicht?", "was denkst du?", "ehrlich unsicher"],
    goodbye: ["muss los, tschüss! 👋", "bis später!", "mein Akku stirbt, bye"],
  },
  it: {
    greeting: ["ciao", "ehi", "ciao a tutti", "buonasera", "ehi ciao"],
    opener: ["qualcun altro si annoia?", "di dove siete?", "che ora è da voi?", "pizza con ananas, sì o no?", "qualcuno ascolta musica?"],
    respond: ["ahah @{handle} vero", "@{handle} ha un punto 👀", "sì @{handle}, letteralmente", "no @{handle} 😂", "d'accordo con @{handle}"],
    react: ["😂", "ahah sì", "davvero?", "👀"],
    reply: ["ciao 👋", "eh sì", "esatto", "e tu?", "interessante"],
    questionReply: ["boh haha", "forse?", "cosa ne pensi?", "non lo so onestamente"],
    goodbye: ["devo andare, ciao! 👋", "a dopo!", "batteria scarica, bye"],
  },
  pt: {
    greeting: ["oi", "olá", "opa, oi", "boa noite", "eaí pessoal"],
    opener: ["mais alguém entediado?", "vocês são de onde?", "que horas são aí?", "pizza com abacaxi, sim ou não?", "alguém ouvindo música?"],
    respond: ["kkk @{handle} verdade", "@{handle} tem um ponto 👀", "sim @{handle}, literal", "não @{handle} 😂", "concordo com @{handle}"],
    react: ["😂", "kkk sim", "sério?", "👀"],
    reply: ["oi 👋", "aham", "exato", "e você?", "interessante"],
    questionReply: ["sei lá kkk", "talvez?", "o que você acha?", "não sei sinceramente"],
    goodbye: ["preciso ir, tchau! 👋", "até logo!", "bateria acabando, valeu"],
  },
  hi: {
    greeting: ["hello hello", "namaste 🙏", "hi yaar", "kaise ho sab"],
    opener: ["aur koi bore ho raha hai?", "sab kahan se ho?", "tum logon ke wahan time kya hai?", "chai or coffee? honest raho", "weekend kab aayega yaar"],
    respond: ["haha @{handle} sahi bola", "@{handle} ki baat mein point hai 👀", "haan @{handle}, bilkul", "arre @{handle} 😂", "main @{handle} se agree karta hoon"],
    react: ["😂", "arre waah", "sach mein?", "👀"],
    reply: ["hello 👋", "haan yaar", "bilkul sahi", "aur tum?", "sahi hai"],
    questionReply: ["pata nahi haha", "shayad?", "tumhe kya lagta hai?", "pakka nahi pata"],
    goodbye: ["chalta hoon, bye! 👋", "baad mein milte hain", "battery khatam, bye yaar"],
  },
  ru: {
    greeting: ["привет", "здравствуйте", "приветик", "добрый вечер"],
    opener: ["кому-то ещё скучно?", "вы откуда?", "который у вас час?", "пицца с ананасом — да или нет?", "кто слушает музыку?"],
    respond: ["хаха @{handle} точно", "у @{handle} есть мысль 👀", "да @{handle}, буквально", "не может быть @{handle} 😂", "согласен с @{handle}"],
    react: ["😂", "хахах да", "серьёзно?", "👀"],
    reply: ["привет 👋", "ага", "точно", "а ты?", "интересно"],
    questionReply: ["без понятия хаха", "может быть?", "а сам как думаешь?", "честно не знаю"],
    goodbye: ["мне пора, пока! 👋", "до встречи!", "батарея умирает, bye"],
  },
  ja: {
    greeting: ["こんにちは", "やあ", "おはよう", "こんばんは"],
    opener: ["暇してる人いる？", "みんなどこから？", "そっちは何時？", "パイナップル・ピザは賛成？", "音楽聴いてる人？"],
    respond: ["@{handle} それな", "@{handle} の言う通り 👀", "うん @{handle}、マジで", "マジで @{handle} 😂"],
    react: ["😂", "それな", "マジ？", "👀"],
    reply: ["やあ 👋", "うんうん", "その通り", "あなたは？"],
    questionReply: ["わかんない笑", "たぶん？", "どう思う？"],
    goodbye: ["行かなきゃ、バイバイ 👋", "またね！", "電池が死ぬ、bye"],
  },
  ko: {
    greeting: ["안녕", "하이하이", "안녕하세요", "헬로"],
    opener: ["지금 심심한 사람?", "다들 어디서 왔어?", "그쪽은 몇 시야?", "파인애플 피자 찬성?", "음악 듣는 사람?"],
    respond: ["@{handle} 맞음 ㅋㅋ", "@{handle} 말에 일리 있어 👀", "응 @{handle} 진짜", "아니 @{handle} 😂"],
    react: ["😂", "ㅋㅋ 맞아", "진짜?", "👀"],
    reply: ["안녕 👋", "응응", "맞아", "넌 어때?"],
    questionReply: ["몰라 ㅋㅋ", "아마도?", "너는 어떻게 생각해?"],
    goodbye: ["가봐야 해, 바이 👋", "또 보자!", "배터리 사망, bye"],
  },
  zh: {
    greeting: ["你好", "嗨", "大家好", "晚上好"],
    opener: ["还有人无聊吗？", "大家都来自哪里？", "你那边几点？", "菠萝披萨，赞成吗？", "有人在听音乐吗？"],
    respond: ["@{handle} 说得对", "@{handle} 有道理 👀", "对啊 @{handle}", "真的假的 @{handle} 😂"],
    react: ["😂", "哈哈对", "真的吗？", "👀"],
    reply: ["你好 👋", "对对", "没错", "你呢？"],
    questionReply: ["不知道哈哈", "可能吧？", "你觉得呢？"],
    goodbye: ["我得走了，拜拜 👋", "回头见！"],
  },
  ar: {
    greeting: ["مرحبا", "أهلا", "هلا", "مساء الخير"],
    opener: ["في أحد زهقان؟", "من وين أنتم؟", "كم الساعة عندكم؟", "بيتزا بالأناناس، نعم ولا؟", "في أحد يسمع موسيقى؟"],
    respond: ["@{handle} صح والله", "@{handle} عنده نقطة 👀", "أيوه @{handle} حرفيا", "لا @{handle} 😂"],
    react: ["😂", "هههه صح", "والله؟", "👀"],
    reply: ["هلا 👋", "أيوه", "بالضبط", "وأنت؟"],
    questionReply: ["ما عندي فكرة ههه", "يمكن؟", "وش رأيك أنت؟"],
    goodbye: ["لازم أمشي، مع السلامة 👋", "إلى اللقاء!"],
  },
  tr: {
    greeting: ["merhaba", "selam", "iyi akşamlar", "hey millet"],
    opener: ["başka sıkılan var mı?", "nerelisiniz?", "sizde saat kaç?", "ananaslı pizza, evet mi hayır mı?", "müzik dinleyen var mı?"],
    respond: ["@{handle} haklı valla", "@{handle} doğru söylüyor 👀", "evet @{handle} harbiden", "yok artık @{handle} 😂"],
    react: ["😂", "haha evet", "ciddi misin?", "👀"],
    reply: ["selam 👋", "evet evet", "aynen", "ya sen?"],
    questionReply: ["hiç bilmiyorum haha", "belki?", "sence ne?"],
    goodbye: ["gitmem gerek, hoşçakal 👋", "görüşürüz!"],
  },
  nl: {
    greeting: ["hoi", "hallo allemaal", "hey", "goedenavond"],
    opener: ["iemand anders zich aan het vervelen?", "waar komen jullie vandaan?", "hoe laat is het bij jou?", "pizza met ananas, ja of nee?", "iemand muziek aan het luisteren?"],
    respond: ["@{handle} heeft een punt 👀", "ja @{handle}, echt", "nee @{handle} 😂", "eens met @{handle}"],
    react: ["😂", "ja echt", "echt?", "👀"],
    reply: ["hoi 👋", "ja ja", "klopt", "en jij?"],
    questionReply: ["geen idee haha", "misschien?", "wat denk jij?"],
    goodbye: ["ik moet gaan, doei! 👋", "tot later!"],
  },
  pl: {
    greeting: ["cześć", "hejka", "dobry wieczór", "halo"],
    opener: ["ktoś jeszcze się nudzi?", "skąd jesteście?", "która u was godzina?", "pizza z ananasem, tak czy nie?", "ktoś słucha muzyki?"],
    respond: ["@{handle} ma rację 👀", "tak @{handle}, serio", "nie @{handle} 😂", "zgadzam się z @{handle}"],
    react: ["😂", "haha tak", "serio?", "👀"],
    reply: ["cześć 👋", "no tak", "dokładnie", "a ty?"],
    questionReply: ["nie mam pojęcia haha", "może?", "a ty co myślisz?"],
    goodbye: ["muszę iść, pa! 👋", "do zobaczenia!"],
  },
  id: {
    greeting: ["halo", "hai semuanya", "selamat malam", "hei"],
    opener: ["ada yang bosen juga?", "kalian dari mana?", "di sana jam berapa?", "pizza nanas, setuju atau nggak?", "ada yang dengerin musik?"],
    respond: ["@{handle} bener juga 👀", "iya @{handle} banget", "nggak bisa @{handle} 😂", "setuju sama @{handle}"],
    react: ["😂", "wkwk iya", "serius?", "👀"],
    reply: ["halo 👋", "iya iya", "betul", "kamu gimana?"],
    questionReply: ["nggak tahu haha", "mungkin?", "menurutmu gimana?"],
    goodbye: ["aku harus pergi, dadah! 👋", "sampai jumpa!"],
  },
  uk: {
    greeting: ["привіт", "вітаю", "добрий вечір", "привіт всім"],
    opener: ["комусь ще нудно?", "ви звідки?", "котра у вас година?", "піца з ананасом — так чи ні?", "хто слухає музику?"],
    respond: ["@{handle} має рацію 👀", "так @{handle}, справді", "ні @{handle} 😂", "згоден з @{handle}"],
    react: ["😂", "ага так", "серйозно?", "👀"],
    reply: ["привіт 👋", "ага", "точно", "а ти?"],
    questionReply: ["без поняття хаха", "можливо?", "а ти як думаєш?"],
    goodbye: ["мушу йти, бувай! 👋", "до зустрічі!"],
  },
  el: {
    greeting: ["γεια", "γεια σας", "καλησπέρα", "χαίρετε"],
    reply: ["γεια 👋", "ναι ναι", "σωστά", "εσύ;"],
    react: ["😂", "χαχα ναι", "αλήθεια;", "👀"],
    goodbye: ["πρέπει να φύγω, γεια! 👋", "τα λέμε!"],
  },
  sv: {
    greeting: ["hej", "hallå allihop", "god kväll", "tjenare"],
    reply: ["hej 👋", "ja precis", "exakt", "och du?"],
    react: ["😂", "haha ja", "på riktigt?", "👀"],
    goodbye: ["måste gå, hejdå! 👋", "vi ses!"],
  },
  th: {
    greeting: ["สวัสดี", "หวัดดีทุกคน", "เฮ้"],
    reply: ["สวัสดี 👋", "ใช่ๆ", "ถูกต้อง", "แล้วเธอ?"],
    react: ["😂", "555 ใช่", "จริงเหรอ?", "👀"],
    goodbye: ["ต้องไปแล้ว บาย 👋", "ไว้เจอกัน!"],
  },
  vi: {
    greeting: ["chào", "xin chào mọi người", "ê"],
    reply: ["chào 👋", "ừ ừ", "đúng rồi", "còn bạn?"],
    react: ["😂", "haha đúng", "thật hả?", "👀"],
    goodbye: ["tôi phải đi đây, bye 👋", "gặp lại sau!"],
  },
  ur: {
    greeting: ["salam", "assalamualaikum", "hello sab ko"],
    reply: ["salam 👋", "haan bilkul", "sahi kaha", "aur tum?"],
    react: ["😂", "haha haan", "sach mein?", "👀"],
    goodbye: ["chalta hoon, Allah Hafiz 👋", "baad mein milenge"],
  },
  bn: {
    greeting: ["hello sobai", "hi hi", "nomoskar"],
    reply: ["hello 👋", "haan thik", "ekdom", "tumi?"],
    react: ["😂", "haha thik bolecho", "shotti?", "👀"],
    goodbye: ["jacchi, bye! 👋", "pore dekha hobe"],
  },
  he: {
    greeting: ["שלום", "היי כולם", "ערב טוב"],
    reply: ["שלום 👋", "כן כן", "בדיוק", "ואתה?"],
    react: ["😂", "חח כן", "ברצינות?", "👀"],
    goodbye: ["צריך ללכת, ביי 👋", "להתראות!"],
  },
};

const BOT_LANG_BY_COUNTRY: Record<string, string> = {
  ES: "es", MX: "es", AR: "es", CO: "es", CL: "es", PE: "es", VE: "es",
  EC: "es", UY: "es", PY: "es", BO: "es", CU: "es", DO: "es", GT: "es",
  HN: "es", NI: "es", PA: "es", SV: "es", CR: "es",
  FR: "fr", BE: "fr", LU: "fr", MC: "fr", SN: "fr", CI: "fr", ML: "fr",
  BF: "fr", NE: "fr", TD: "fr", CM: "fr", CD: "fr", CG: "fr", GN: "fr",
  GW: "fr", BJ: "fr", TG: "fr", GA: "fr", GQ: "fr", DJ: "fr", KM: "fr",
  MG: "fr", CA: "fr",
  DE: "de", AT: "de", CH: "de", LI: "de",
  IT: "it", SM: "it", VA: "it",
  PT: "pt", BR: "pt", AO: "pt", MZ: "pt", CV: "pt", ST: "pt", TL: "pt",
  IN: "hi",
  PK: "ur",
  BD: "bn",
  RU: "ru", BY: "ru", KZ: "ru", KG: "ru",
  UA: "uk",
  PL: "pl",
  GR: "el",
  SE: "sv",
  TH: "th",
  VN: "vi",
  JP: "ja",
  KR: "ko", KP: "ko",
  CN: "zh", TW: "zh", HK: "zh", MO: "zh",
  SA: "ar", AE: "ar", QA: "ar", KW: "ar", OM: "ar", BH: "ar", JO: "ar",
  LB: "ar", PS: "ar", IQ: "ar", SY: "ar", YE: "ar", EG: "ar", LY: "ar",
  TN: "ar", DZ: "ar", MA: "ar", SD: "ar", SO: "ar", ER: "ar", MR: "ar",
  TR: "tr", CY: "tr",
  NL: "nl", SR: "nl",
  ID: "id",
  IL: "he",
};

interface WaitingMember {
  ws: WebSocket;
  attachment: MemberAttachment;
}

interface RoomRuntime {
  id: string;
  members: RoomMember[];
  timers: Set<number>;
  lastReplyAt: Map<string, number>;
  createdAt: number;
  /** True while a bot-to-bot conversation step is pending for this room. */
  convoScheduled: boolean;
  /** Last bot that spoke in a bot-to-bot exchange (for turn-taking). */
  lastSpeakerId: string | null;
  /** Consecutive real messages the bots have ignored in a solo room. */
  ignoredUserStreak: number;
  /** Recent bot lines, so the same canned text does not repeat back-to-back. */
  lastBotText: string;
  lastTextByBot: Map<string, string>;
  /** Set once the one-minute solo bot conversation is being wrapped up. */
  ending: boolean;
}

/**
 * The lobby owns the whole experience: the waiting line, four-person room
 * formation, chat relay, online count, and (optional) verification.
 *
 * It is deliberately stateless between events. The waiting line and every room
 * roster are rebuilt from hibernatable WebSocket attachments after a wake-up,
 * so eviction cannot lose a match. Message history is never stored.
 *
 * Protocol:
 *   client -> { t: "join" | "next" | "msg" | "typing" | "stop" }
 *   server -> { t: "online" | "country" | "waiting" | "room" |
 *               "msg" | "typing" | "stop" | "member-left" | "busy" }
 */
export class Lobby extends DurableObject<Env> {
  private socketIndex: Map<string, WebSocket> | null = null;
  private rooms = new Map<string, RoomRuntime>();
  /**
   * Every bot line already sent by this lobby instance (lowercased).
   * pickBotLine regenerates until the line is not in here, so bots never
   * repeat themselves. In-memory only: no message content is persisted.
   */
  private usedBotLines = new Set<string>();

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return jsonResponse({
        ok: true,
        service: "4strangers",
        roomSize: ROOM_SIZE,
        verification: this.verificationEnabled(),
        now: Date.now(),
      });
    }

    if (url.pathname === "/api/config") {
      return jsonResponse({
        verify: this.verificationEnabled(),
        siteKey: this.env.TURNSTILE_SITE_KEY ?? null,
      });
    }

    if (url.pathname === "/api/verify") {
      return this.handleVerify(request);
    }

    if (url.pathname === "/ws") {
      return this.handleSocket(request);
    }

    return jsonError(404, "Unknown realtime endpoint.");
  }

  async webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    const attachment = this.readAttachment(ws);
    if (!attachment) return;

    const data = parseClientMessage(message);
    if (!data || typeof data.t !== "string") return;

    switch (data.t) {
      case "join":
        this.join(ws, attachment);
        break;
      case "next":
        this.moveOn(ws, attachment);
        break;
      case "msg":
        this.relayMessage(attachment, data.m);
        break;
      case "typing":
        this.relay(attachment, { t: "typing" });
        break;
      case "stop":
        this.relay(attachment, { t: "stop" });
        break;
    }
  }

  async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    const attachment = this.readAttachment(ws);
    if (attachment) this.depart(ws, attachment);

    replyToClose(ws, code, reason);
    this.broadcastOnline();
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const attachment = this.readAttachment(ws);
    if (attachment) this.depart(ws, attachment);

    closeSocket(ws, 1011, "socket error");
    this.broadcastOnline();
  }

  private async handleSocket(request: Request): Promise<Response> {
    if (!isWebSocketUpgrade(request)) {
      return jsonError(426, "This endpoint expects a WebSocket upgrade.");
    }

    if (!isAllowedOrigin(request, this.env.ALLOWED_ORIGINS)) {
      return jsonError(403, "This origin is not allowed to open the lobby.");
    }

    if (this.verificationEnabled()) {
      const url = new URL(request.url);
      const ticket = url.searchParams.get("ticket") ?? "";
      const secret = this.ticketSecret();
      if (!ticket || !secret || !(await verifyTicket(ticket, secret))) {
        return jsonError(401, "Verification required. Please try again.");
      }
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];

    // Hibernation API: do not call server.accept().
    this.ctx.acceptWebSocket(server);

    const country = countryInfoFromCode(
      request.headers.get("x-country-code"),
    );
    const attachment: MemberAttachment = {
      state: "idle",
      memberId: crypto.randomUUID(),
      joinedAt: Date.now(),
      code: country.code,
      name: country.name,
      roomId: null,
    };
    server.serializeAttachment(attachment);
    this.index().set(attachment.memberId, server);

    sendJson(server, {
      t: "country",
      code: country.code,
      name: country.name,
    });
    this.broadcastOnline();

    return new Response(null, { status: 101, webSocket: client });
  }

  private join(ws: WebSocket, attachment: MemberAttachment): void {
    if (attachment.state === "in-room" && attachment.roomId) return;
    this.enqueue(ws, attachment);
  }

  private moveOn(ws: WebSocket, attachment: MemberAttachment): void {
    if (attachment.state === "in-room") {
      this.leaveRoom(attachment, ws);
    }

    const fresh = this.readAttachment(ws) ?? attachment;
    this.enqueue(ws, fresh);
  }

  private enqueue(
    ws: WebSocket,
    attachment: MemberAttachment,
    readyInMs?: number,
  ): void {
    const joinedAt =
      readyInMs === undefined
        ? Date.now()
        : Date.now() - Math.max(0, GATHER_MS - readyInMs);
    const waiting: MemberAttachment = {
      ...attachment,
      state: "waiting",
      joinedAt,
      roomId: null,
      roomMembers: undefined,
      roomStartedAt: undefined,
    };

    this.writeAttachment(ws, waiting);
    this.index().set(waiting.memberId, ws);
    sendJson(ws, { t: "waiting" });
    this.scheduleFormation();
  }

  /**
   * The gather window uses a Durable Object alarm instead of a timer so a
   * waiting visitor still gets a room if the object hibernates before it
   * expires. Only the deadline is stored; no message or identity is persisted.
   */
  async alarm(): Promise<void> {
    this.formRooms();
  }

  private scheduleFormation(): void {
    const waiting = this.waitingMembers();
    if (waiting.length === 0) {
      void this.ctx.storage.deleteAlarm().catch(() => {});
      return;
    }

    if (waiting.length >= ROOM_SIZE) {
      void this.ctx.storage.deleteAlarm().catch(() => {});
      this.formRooms();
      return;
    }

    const oldest = waiting[0];
    if (!oldest) return;

    const deadline = oldest.attachment.joinedAt + GATHER_MS;
    void this.ctx.storage
      .setAlarm(Math.max(Date.now() + 50, deadline))
      .catch(() => {});
  }

  private formRooms(): void {
    let waiting = this.waitingMembers();

    while (waiting.length >= ROOM_SIZE) {
      this.createRoom(waiting.slice(0, ROOM_SIZE));
      waiting = waiting.slice(ROOM_SIZE);
    }

    const oldest = waiting[0];
    if (oldest && Date.now() - oldest.attachment.joinedAt >= GATHER_MS) {
      this.createRoom(waiting);
      waiting = [];
    }

    if (waiting.length > 0) this.scheduleFormation();
  }

  private createRoom(waiting: WaitingMember[]): void {
    const real = waiting
      .map((member) => this.readAttachment(member.ws) ?? member.attachment)
      .filter((attachment) => attachment.state === "waiting");

    if (real.length === 0) return;

    const profiles: Array<{ code: string; name: string }> = real.map(
      (member) => ({ code: member.code, name: member.name }),
    );

    for (let seat = profiles.length; seat < ROOM_SIZE; seat += 1) {
      const used = new Set(profiles.map((profile) => profile.code));
      let country = countryInfoFromCode(pick(BOT_COUNTRIES));
      for (let attempt = 0; attempt < 12 && used.has(country.code); attempt += 1) {
        country = countryInfoFromCode(pick(BOT_COUNTRIES));
      }
      profiles.push({ code: country.code, name: country.name });
    }

    const handles = uniqueHandles(profiles);
    const members: RoomMember[] = profiles.map((profile, index) => ({
      id: index < real.length ? real[index]!.memberId : `bot-${crypto.randomUUID()}`,
      code: profile.code,
      name: profile.name,
      handle: handles[index]!,
      bot: index >= real.length,
    }));

    const room: RoomRuntime = {
      id: crypto.randomUUID(),
      members,
      timers: new Set(),
      lastReplyAt: new Map(),
      createdAt: Date.now(),
      convoScheduled: false,
      lastSpeakerId: null,
      ignoredUserStreak: 0,
      lastBotText: "",
      lastTextByBot: new Map(),
      ending: false,
    };
    this.rooms.set(room.id, room);

    for (const attachment of real) {
      const ws = this.findSocket(attachment.memberId);
      if (!ws) continue;
      this.writeAttachment(ws, {
        ...attachment,
        state: "in-room",
        roomId: room.id,
        roomMembers: members,
        roomStartedAt: room.createdAt,
      });
    }

    this.publishRoom(room);
    this.scheduleBots(room);
  }

  private relayMessage(attachment: MemberAttachment, raw: unknown): void {
    const room = this.roomFor(attachment);
    if (!room) return;

    const member = room.members.find(
      (candidate) => candidate.id === attachment.memberId && !candidate.bot,
    );
    if (!member) return;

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
    this.maybeBotReply(room, text);
  }

  private relay(
    attachment: MemberAttachment,
    payload: Record<string, unknown>,
  ): void {
    const room = this.roomFor(attachment);
    if (!room) return;

    const member = room.members.find(
      (candidate) => candidate.id === attachment.memberId && !candidate.bot,
    );
    if (!member) return;

    this.broadcastToRoom(room, { ...payload, from: member.id }, member.id);
  }

  private leaveRoom(attachment: MemberAttachment, ws?: WebSocket): void {
    const room = this.roomFor(attachment);
    if (!room) {
      if (ws) this.clearRoomAttachment(ws, attachment);
      return;
    }

    const member = room.members.find(
      (candidate) => candidate.id === attachment.memberId,
    );
    if (!member) {
      if (ws) this.clearRoomAttachment(ws, attachment);
      return;
    }

    room.members = room.members.filter(
      (candidate) => candidate.id !== member.id,
    );

    this.broadcastToRoom(room, {
      t: "member-left",
      id: member.id,
      code: member.code,
      name: member.name,
      handle: member.handle,
    });

    if (room.members.some((candidate) => !candidate.bot)) {
      this.publishRoom(room);
    } else {
      this.destroyRoom(room);
    }

    if (ws) this.clearRoomAttachment(ws, attachment);
  }

  private depart(ws: WebSocket, attachment: MemberAttachment): void {
    if (attachment.state === "in-room") {
      this.leaveRoom(attachment, ws);
    }

    this.writeAttachment(ws, {
      ...attachment,
      state: "idle",
      roomId: null,
      roomMembers: undefined,
      roomStartedAt: undefined,
    });
    this.socketIndex?.delete(attachment.memberId);
  }

  private clearRoomAttachment(
    ws: WebSocket,
    attachment: MemberAttachment,
  ): void {
    this.writeAttachment(ws, {
      ...attachment,
      state: "idle",
      roomId: null,
      roomMembers: undefined,
      roomStartedAt: undefined,
    });
  }

  private publishRoom(room: RoomRuntime): void {
    const roster = room.members.map(({ id, code, name, handle }) => ({
      id,
      code,
      name,
      handle,
    }));

    for (const member of room.members) {
      if (member.bot) continue;
      const ws = this.findSocket(member.id);
      if (!ws) continue;

      const attachment = this.readAttachment(ws);
      if (!attachment) continue;

      this.writeAttachment(ws, {
        ...attachment,
        state: "in-room",
        roomId: room.id,
        roomMembers: room.members,
        roomStartedAt: attachment.roomStartedAt ?? room.createdAt,
      });

      sendJson(ws, {
        t: "room",
        id: room.id,
        you: member.id,
        members: roster,
      });
    }
  }

  private broadcastToRoom(
    room: RoomRuntime,
    payload: Record<string, unknown>,
    exceptId?: string,
  ): void {
    for (const member of room.members) {
      if (member.bot || member.id === exceptId) continue;
      const ws = this.findSocket(member.id);
      if (ws) sendJson(ws, payload);
    }
  }

  private scheduleBots(room: RoomRuntime): void {
    const bots = room.members.filter((member) => member.bot);
    if (bots.length === 0) return;

    // Every bot seat greets on a staggered schedule, so a fresh room visibly
    // has four people in it — not just the one bot that happened to speak first.
    const order = shuffle(bots);
    order.forEach((bot, index) => {
      const delay =
        randomBetween(1_100, 2_400) + index * randomBetween(700, 1_400);
      this.botGreeting(room, bot, delay);
    });

    if (this.isSoloBotRoom(room)) {
      // Solo rooms (one real visitor + bots) get a bot-to-bot conversation
      // that is hard-capped at one minute, then the visitor is switched to a
      // fresh room. Rooms with 2+ real visitors never get bot-to-bot theatre:
      // their bots just greet and occasionally answer a real message.
      this.scheduleBotConversation(room, randomBetween(5_500, 8_500));
      const untilLimit = Math.max(
        1_000,
        room.createdAt + BOT_ROOM_LIMIT_MS - Date.now(),
      );
      this.after(room, untilLimit, () => this.endSoloBotRoom(room));
    }
  }

  private isSoloBotRoom(room: RoomRuntime): boolean {
    const realCount = room.members.filter((member) => !member.bot).length;
    const botCount = room.members.filter((member) => member.bot).length;
    return realCount === 1 && botCount > 0;
  }

  private botRoomExpired(room: RoomRuntime): boolean {
    return Date.now() - room.createdAt >= BOT_ROOM_LIMIT_MS;
  }

  /**
   * One-shot chain for solo rooms: bots talk to *each other* in turns — an
   * opener, then another bot responds (often naming the previous bot),
   * sometimes a question back. Each fire schedules the next one-shot; nothing
   * here is a recurring interval, and destroyRoom() clears the pending timer.
   */
  private scheduleBotConversation(room: RoomRuntime, delayMs?: number): void {
    if (room.convoScheduled || room.ending) return;
    if (!this.isSoloBotRoom(room)) return;
    room.convoScheduled = true;

    const delay = delayMs ?? randomBetween(4_500, 9_500);
    this.after(room, delay, () => {
      room.convoScheduled = false;

      if (room.ending) return;
      if (!this.isSoloBotRoom(room)) return;
      if (this.botRoomExpired(room)) {
        this.endSoloBotRoom(room);
        return;
      }

      const bots = room.members.filter((member) => member.bot);
      if (bots.length === 0) return;

      const previous =
        bots.find((bot) => bot.id === room.lastSpeakerId) ?? null;
      const speakerPool =
        previous && bots.length > 1
          ? bots.filter((bot) => bot.id !== previous.id)
          : bots;
      const speaker = pick(speakerPool);
      const others = bots.filter((bot) => bot.id !== speaker.id);
      const target =
        previous && previous.id !== speaker.id
          ? previous
          : others.length > 0
            ? pick(others)
            : speaker;

      const roll = Math.random();
      let kind: BotLineKind;
      if (!previous) {
        kind = "opener";
      } else if (roll < 0.55) {
        kind = "respond";
      } else if (roll < 0.8) {
        kind = "opener";
      } else if (roll < 0.9) {
        kind = "react";
      } else {
        kind = "opener";
      }

      room.lastReplyAt.set(speaker.id, Date.now());
      room.lastSpeakerId = speaker.id;
      this.botTyping(room, speaker, () => {
        this.botSay(
          room,
          speaker,
          this.pickBotLine(room, speaker, kind, target.handle),
        );
      });

      this.scheduleBotConversation(room);
    });
  }

  /**
   * Ends a solo bot room at the one-minute mark: bots wrap up, leave, and
   * the lone real visitor is requeued almost immediately so they land in a
   * fresh room instead of sitting in a dead one.
   */
  private endSoloBotRoom(room: RoomRuntime): void {
    if (room.ending) return;
    if (this.rooms.get(room.id) !== room) return;
    if (!this.isSoloBotRoom(room)) return;

    room.ending = true;
    room.convoScheduled = false;
    for (const timer of room.timers) clearTimeout(timer);
    room.timers.clear();

    const bots = shuffle(room.members.filter((member) => member.bot));
    if (bots.length === 0) return;

    const greeter = bots[0]!;
    this.botSay(
      room,
      greeter,
      this.pickBotLine(room, greeter, "goodbye", "everyone"),
    );

    bots.forEach((bot, index) => {
      this.after(room, 900 + index * randomBetween(450, 850), () => {
        if (this.rooms.get(room.id) !== room) return;

        room.members = room.members.filter(
          (member) => member.id !== bot.id,
        );
        this.broadcastToRoom(room, {
          t: "member-left",
          id: bot.id,
          code: bot.code,
          name: bot.name,
          handle: bot.handle,
        });

        const reals = room.members.filter((member) => !member.bot);
        if (reals.length === 0) {
          this.destroyRoom(room);
          return;
        }

        this.publishRoom(room);

        if (index === bots.length - 1) {
          const roomId = room.id;
          const stranded = [...reals];
          this.destroyRoom(room);
          setTimeout(() => {
            for (const member of stranded) {
              const ws = this.findSocket(member.id);
              if (!ws) continue;
              const attachment = this.readAttachment(ws);
              // The visitor may have clicked Skip in the meantime; only
              // auto-switch someone still attached to the dead room.
              if (!attachment || attachment.roomId !== roomId) continue;
              this.enqueue(ws, attachment, 900);
            }
          }, 700);
        }
      });
    });
  }

  private botGreeting(room: RoomRuntime, bot: RoomMember, delay: number): void {
    this.after(room, delay, () => {
      if (!this.hasBot(room, bot)) return;
      if (room.ending) return;
      const others = room.members.filter(
        (member) => member.bot && member.id !== bot.id,
      );
      const target = others.length > 0 ? pick(others).handle : "everyone";
      this.botTyping(room, bot, () => {
        room.lastSpeakerId = bot.id;
        this.botSay(room, bot, this.pickBotLine(room, bot, "greeting", target));
      });
    });
  }

  private botTyping(
    room: RoomRuntime,
    bot: RoomMember,
    done: () => void,
  ): void {
    if (!this.hasBot(room, bot)) return;
    this.broadcastToRoom(room, { t: "typing", from: bot.id });

    this.after(room, randomBetween(800, 1_600), () => {
      if (!this.hasBot(room, bot)) return;
      this.broadcastToRoom(room, { t: "stop", from: bot.id });
      done();
    });
  }

  private botSay(room: RoomRuntime, bot: RoomMember, text: string): void {
    if (!this.hasBot(room, bot)) return;
    room.lastBotText = text;
    room.lastTextByBot.set(bot.id, text);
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
   * Generates a bot line that this lobby has never sent before. Lines are
   * assembled from templates + slots (see BOT_LINES), in the bot's country
   * language sometimes (about one time in three; greetings a little more
   * often) and English otherwise. Every generated candidate is checked
   * against usedBotLines and regenerated until fresh; if a kind's
   * combinations ever run dry, a tail variation keeps the text unique.
   */
  private pickBotLine(
    room: RoomRuntime,
    bot: RoomMember,
    kind: BotLineKind,
    targetHandle?: string,
  ): string {
    const handle = targetHandle ?? pick(["everyone", "all", "you guys"]);
    const roomKey = room.lastBotText.trim().toLowerCase();
    let candidate = "";

    for (let attempt = 0; attempt < 16; attempt += 1) {
      candidate = this.generateBotLine(bot, kind, handle);
      const key = candidate.trim().toLowerCase();
      if (!this.usedBotLines.has(key) && key !== roomKey) {
        this.usedBotLines.add(key);
        return candidate;
      }
    }

    for (let attempt = 0; attempt < BOT_FALLBACK_TAILS.length; attempt += 1) {
      const varied = `${candidate}${BOT_FALLBACK_TAILS[attempt]}`;
      const key = varied.trim().toLowerCase();
      if (!this.usedBotLines.has(key)) {
        this.usedBotLines.add(key);
        return varied;
      }
    }

    const lastResort = `${candidate} — ${pick(BOT_TOPICS)}`;
    this.usedBotLines.add(lastResort.trim().toLowerCase());
    return lastResort;
  }

  private generateBotLine(
    bot: RoomMember,
    kind: BotLineKind,
    handle: string,
  ): string {
    let templates = BOT_LINES[kind];
    let native = false;
    const lang = BOT_LANG_BY_COUNTRY[bot.code];
    const pack = lang ? BOT_LANGUAGE_PACKS[lang] : undefined;
    const nativeChance = kind === "greeting" ? 0.45 : 0.32;

    if (pack && Math.random() < nativeChance) {
      const nativeTemplates = pack[kind];
      if (nativeTemplates && nativeTemplates.length > 0) {
        templates = nativeTemplates;
        native = true;
      }
    }

    const text = pick(templates)
      .replaceAll("{handle}", handle)
      .replaceAll("{other}", handle)
      .replaceAll("{topic}", pick(BOT_TOPICS))
      .replaceAll("{activity}", pick(BOT_ACTIVITIES))
      .replaceAll("{food}", pick(BOT_FOODS))
      .replaceAll("{emoji}", pick(BOT_EMOJIS))
      .replaceAll("{daypart}", pick(BOT_DAYPARTS));

    const ending = pick(native ? BOT_NATIVE_ENDINGS : BOT_ENDINGS);
    return ending && !text.endsWith(ending) ? `${text}${ending}` : text;
  }

  private maybeBotReply(room: RoomRuntime, text: string): void {
    if (room.ending) return;

    const bots = room.members.filter((member) => member.bot);
    if (bots.length === 0) return;

    const solo = this.isSoloBotRoom(room);

    if (solo && this.botRoomExpired(room)) {
      this.endSoloBotRoom(room);
      return;
    }

    // A room rebuilt after hibernation lost its pending conversation timer;
    // restart the chain the next time a real message wakes the object.
    if (solo && !room.convoScheduled) {
      this.scheduleBotConversation(room, randomBetween(2_500, 5_000));
    }

    const now = Date.now();
    const eligible = bots.filter(
      (bot) => now - (room.lastReplyAt.get(bot.id) ?? 0) >= 4_500,
    );
    if (eligible.length === 0) return;

    const isQuestion = text.trim().endsWith("?");
    let respond: boolean;

    if (solo) {
      // Bots may answer the fourth (real) person or pointedly carry on
      // talking to each other — but never ignore two messages in a row:
      // after two ignored messages the next one always gets an answer.
      if (room.ignoredUserStreak >= 2) {
        respond = true;
      } else {
        const chance = isQuestion ? 0.65 : 0.55;
        respond = Math.random() < chance;
      }
    } else {
      respond = Math.random() < 0.35;
    }

    if (!respond) {
      if (solo) room.ignoredUserStreak += 1;
      return;
    }

    if (solo) room.ignoredUserStreak = 0;

    const bot = pick(eligible);
    room.lastReplyAt.set(bot.id, now);
    if (solo) room.lastSpeakerId = bot.id;

    this.after(room, randomBetween(600, 1_600), () => {
      if (!this.hasBot(room, bot)) return;
      if (room.ending) return;

      this.botTyping(room, bot, () => {
        const kind: BotLineKind = isQuestion ? "questionReply" : "reply";
        this.botSay(room, bot, this.pickBotLine(room, bot, kind));
      });
    });
  }

  private hasBot(room: RoomRuntime, bot: RoomMember): boolean {
    return (
      this.rooms.get(room.id) === room &&
      room.members.some((member) => member.id === bot.id && member.bot)
    );
  }

  private after(room: RoomRuntime, delay: number, callback: () => void): void {
    const timer = setTimeout(() => {
      room.timers.delete(timer);
      if (this.rooms.get(room.id) !== room) return;
      callback();
    }, delay);

    room.timers.add(timer);
  }

  private destroyRoom(room: RoomRuntime): void {
    for (const timer of room.timers) clearTimeout(timer);
    room.timers.clear();
    this.rooms.delete(room.id);
  }

  private roomFor(attachment: MemberAttachment): RoomRuntime | null {
    if (!attachment.roomId) return null;

    const existing = this.rooms.get(attachment.roomId);
    if (existing) return existing;

    const members = attachment.roomMembers;
    if (!members || members.length === 0) return null;

    const room: RoomRuntime = {
      id: attachment.roomId,
      members,
      timers: new Set(),
      lastReplyAt: new Map(),
      createdAt: attachment.roomStartedAt ?? Date.now(),
      convoScheduled: false,
      lastSpeakerId: null,
      ignoredUserStreak: 0,
      lastBotText: "",
      lastTextByBot: new Map(),
      ending: false,
    };
    this.rooms.set(room.id, room);
    return room;
  }

  private waitingMembers(): WaitingMember[] {
    const members: WaitingMember[] = [];

    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== 1) continue;

      const attachment = this.readAttachment(ws);
      if (!attachment || attachment.state !== "waiting") continue;

      members.push({ ws, attachment });
    }

    members.sort(
      (a, b) =>
        a.attachment.joinedAt - b.attachment.joinedAt ||
        a.attachment.memberId.localeCompare(b.attachment.memberId),
    );

    return members;
  }

  private onlineCount(): number {
    return this.ctx
      .getWebSockets()
      .filter((ws) => ws.readyState === 1).length;
  }

  private broadcastOnline(): void {
    const count = this.onlineCount();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== 1) continue;
      sendJson(ws, { t: "online", count });
    }
  }

  private index(): Map<string, WebSocket> {
    if (this.socketIndex) return this.socketIndex;

    const index = new Map<string, WebSocket>();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== 1) continue;
      const attachment = this.readAttachment(ws);
      if (attachment) index.set(attachment.memberId, ws);
    }

    this.socketIndex = index;
    return index;
  }

  private findSocket(memberId: string): WebSocket | null {
    const indexed = this.index().get(memberId);
    if (indexed && indexed.readyState === 1) return indexed;

    // The index can be stale after a hibernation cycle or a missed close.
    this.socketIndex = null;
    return this.index().get(memberId) ?? null;
  }

  private readAttachment(ws: WebSocket): MemberAttachment | null {
    const attachment = ws.deserializeAttachment() as MemberAttachment | null;
    if (!attachment || typeof attachment.memberId !== "string") return null;
    return attachment;
  }

  private writeAttachment(ws: WebSocket, attachment: MemberAttachment): void {
    try {
      ws.serializeAttachment(attachment);
    } catch {
      // A socket can disappear between events; callers tolerate lost state.
    }
  }

  private verificationEnabled(): boolean {
    return Boolean(
      this.env.TURNSTILE_SITE_KEY && this.env.TURNSTILE_SECRET,
    );
  }

  private ticketSecret(): string {
    return this.env.TICKET_SECRET ?? this.env.TURNSTILE_SECRET ?? "";
  }

  private async handleVerify(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return jsonError(405, "Use POST to verify.");
    }

    if (!this.verificationEnabled()) {
      return jsonResponse({ ok: true, ticket: "" });
    }

    let token = "";
    try {
      const body: unknown = await request.json();
      if (body && typeof body === "object" && !Array.isArray(body)) {
        const raw = (body as { token?: unknown }).token;
        if (typeof raw === "string") token = raw;
      }
    } catch {
      return jsonError(400, "The verification request was not valid JSON.");
    }

    if (!token) {
      return jsonError(400, "Missing verification token.");
    }

    const form = new FormData();
    form.set("secret", this.env.TURNSTILE_SECRET ?? "");
    form.set("response", token);

    const remoteIp = request.headers.get("cf-connecting-ip");
    if (remoteIp) form.set("remoteip", remoteIp);

    let success = false;
    try {
      const response = await fetch(
        "https://challenges.cloudflare.com/turnstile/v0/siteverify",
        { method: "POST", body: form },
      );
      const result = (await response.json()) as { success?: boolean };
      success = result.success === true;
    } catch {
      return jsonError(502, "The verification service is unavailable.");
    }

    if (!success) {
      return jsonError(403, "Verification failed. Please try again.");
    }

    const secret = this.ticketSecret();
    if (!secret) {
      return jsonError(500, "Verification is misconfigured.");
    }

    return jsonResponse({ ok: true, ticket: await createTicket(secret) });
  }
}

function randomBetween(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

function pick<T>(list: readonly T[]): T {
  return list[Math.floor(Math.random() * list.length)]!;
}

function shuffle<T>(list: readonly T[]): T[] {
  const copy = [...list];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1));
    [copy[index], copy[swap]] = [copy[swap]!, copy[index]!];
  }
  return copy;
}

function uniqueHandles(profiles: Array<{ code: string; name: string }>): string[] {
  const seen = new Map<string, number>();

  return profiles.map((profile) => {
    const base = profile.name || profile.code || "Stranger";
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return count === 1 ? base : `${base} ${count}`;
  });
}
