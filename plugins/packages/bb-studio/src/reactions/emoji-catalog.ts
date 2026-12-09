// Curated Unicode emoji catalog, keyword search, and recent-emoji storage for
// the reaction picker. Kept dependency-free so the plugin bundle stays small.

export type EmojiCategoryId =
  | "smileys"
  | "hands"
  | "celebrations"
  | "objects"
  | "symbols";

export interface EmojiCategory {
  readonly id: EmojiCategoryId;
  readonly label: string;
  readonly icon: string;
}

export interface EmojiEntry {
  readonly emoji: string;
  readonly name: string;
  readonly keywords: readonly string[];
  readonly category: EmojiCategoryId;
}

export const EMOJI_CATEGORIES: readonly EmojiCategory[] = [
  { id: "smileys", label: "Smileys", icon: "😀" },
  { id: "hands", label: "Hands", icon: "👍" },
  { id: "celebrations", label: "Celebrations", icon: "🎉" },
  { id: "objects", label: "Objects", icon: "🚀" },
  { id: "symbols", label: "Symbols", icon: "✅" },
] as const;

type RawTuple = readonly [emoji: string, name: string, keywords: string];

const RAW_BY_CATEGORY: Readonly<Record<EmojiCategoryId, readonly RawTuple[]>> = {
  smileys: [
    ["😀", "grinning", "happy smile face grin"],
    ["😃", "smiley", "happy joy smile"],
    ["😄", "smile", "happy joy laugh"],
    ["😁", "grin", "happy teeth smile"],
    ["😆", "laughing", "laugh lol haha"],
    ["😅", "sweat smile", "nervous relief phew laugh"],
    ["🤣", "rofl", "laugh rolling floor lol hilarious"],
    ["😂", "joy", "laugh cry tears lol haha"],
    ["🙂", "slightly smiling", "smile ok"],
    ["🙃", "upside down", "silly sarcasm"],
    ["😉", "wink", "flirt joke"],
    ["😊", "blush", "happy warm smile"],
    ["😇", "innocent", "angel halo"],
    ["🥰", "smiling hearts", "love adore crush"],
    ["😍", "heart eyes", "love crush adore"],
    ["🤩", "star struck", "wow excited amazed"],
    ["😘", "kiss", "love heart"],
    ["😋", "yum", "delicious tasty food"],
    ["😛", "stuck out tongue", "playful silly"],
    ["😜", "winking tongue", "playful joke crazy"],
    ["🤪", "zany", "goofy wild crazy"],
    ["🤨", "raised eyebrow", "skeptical doubt hmm"],
    ["🧐", "monocle", "inspect curious detective"],
    ["🤓", "nerd", "geek smart glasses"],
    ["😎", "sunglasses", "cool awesome"],
    ["🥳", "partying", "party celebrate birthday"],
    ["😏", "smirk", "smug sly"],
    ["😒", "unamused", "meh annoyed"],
    ["😞", "disappointed", "sad down"],
    ["😔", "pensive", "sad thoughtful sorry"],
    ["😟", "worried", "concerned anxious"],
    ["😕", "confused", "unsure"],
    ["🙁", "slightly frowning", "sad"],
    ["😣", "persevere", "struggle"],
    ["😖", "confounded", "frustrated"],
    ["😫", "tired", "exhausted weary"],
    ["😩", "weary", "tired groan"],
    ["🥺", "pleading", "puppy eyes please"],
    ["😢", "cry", "sad tear"],
    ["😭", "sob", "crying tears sad"],
    ["😤", "triumph", "huff frustrated proud"],
    ["😠", "angry", "mad"],
    ["😡", "rage", "angry furious mad"],
    ["🤬", "cursing", "angry swear"],
    ["🤯", "exploding head", "mind blown shocked wow"],
    ["😳", "flushed", "embarrassed surprised"],
    ["🥵", "hot", "sweat heat"],
    ["🥶", "cold", "freezing chill"],
    ["😱", "scream", "shocked fear omg"],
    ["😨", "fearful", "scared"],
    ["😰", "anxious", "nervous sweat"],
    ["😥", "sad relieved", "phew"],
    ["🤗", "hugging", "hug warm"],
    ["🤔", "thinking", "hmm wonder consider"],
    ["🫣", "peeking", "shy nervous peek"],
    ["🤭", "hand over mouth", "oops giggle"],
    ["🫢", "open eyes hand over mouth", "gasp surprised"],
    ["🫡", "salute", "respect sir yes"],
    ["🤫", "shushing", "quiet secret shh"],
    ["🫠", "melting", "awkward hot dissolve"],
    ["🤥", "lying", "pinocchio"],
    ["😶", "no mouth", "speechless silent"],
    ["😐", "neutral", "meh blank"],
    ["😑", "expressionless", "blank deadpan"],
    ["😬", "grimacing", "awkward yikes cringe"],
    ["🙄", "rolling eyes", "eyeroll whatever"],
    ["😯", "hushed", "surprised"],
    ["😮", "open mouth", "wow surprised"],
    ["😲", "astonished", "shocked wow"],
    ["🥱", "yawning", "tired sleepy bored"],
    ["😴", "sleeping", "zzz tired"],
    ["🤤", "drooling", "hungry yum"],
    ["😪", "sleepy", "tired"],
    ["😵", "dizzy", "woozy confused"],
    ["🤐", "zipper mouth", "secret quiet"],
    ["🥴", "woozy", "tipsy dizzy"],
    ["🤢", "nauseated", "sick gross"],
    ["🤮", "vomiting", "sick gross"],
    ["🤧", "sneezing", "sick achoo"],
    ["🤒", "thermometer", "sick fever"],
    ["🤕", "bandage", "hurt injured"],
    ["🤠", "cowboy", "yeehaw hat"],
    ["🤡", "clown", "silly joke"],
    ["👻", "ghost", "spooky halloween"],
    ["💀", "skull", "dead lol rip"],
    ["👽", "alien", "space ufo"],
    ["🤖", "robot", "bot ai"],
    ["💩", "poop", "crap"],
    ["🐸", "frog", "bufo toad"],
    ["👀", "eyes", "look watching curious see"],
  ],
  hands: [
    ["👍", "thumbs up", "yes ok approve good like +1"],
    ["👎", "thumbs down", "no bad disapprove -1"],
    ["👏", "clap", "applause bravo congrats"],
    ["🙌", "raising hands", "hooray praise celebrate yay"],
    ["🫶", "heart hands", "love care"],
    ["🤝", "handshake", "deal agree partner"],
    ["🙏", "pray", "please thanks grateful hope"],
    ["✌️", "victory", "peace two"],
    ["🤞", "crossed fingers", "luck hope"],
    ["🤟", "love you", "rock hand"],
    ["🤘", "sign of the horns", "rock metal"],
    ["👌", "ok hand", "perfect nice good"],
    ["🤌", "pinched fingers", "chef kiss italian"],
    ["🤏", "pinching hand", "small tiny bit"],
    ["👈", "point left", "left"],
    ["👉", "point right", "right"],
    ["👆", "point up", "up above"],
    ["👇", "point down", "down below"],
    ["☝️", "index pointing up", "one wait idea"],
    ["✋", "raised hand", "stop high five"],
    ["🤚", "raised back of hand", "stop"],
    ["🖐️", "hand with fingers splayed", "five stop"],
    ["🖖", "vulcan salute", "spock star trek"],
    ["👋", "wave", "hello hi bye"],
    ["🤙", "call me", "shaka chill"],
    ["💪", "muscle", "strong flex gym power"],
    ["✊", "raised fist", "power solidarity"],
    ["👊", "oncoming fist", "bump punch bro"],
    ["🤛", "left fist", "bump"],
    ["🤜", "right fist", "bump"],
    ["✍️", "writing hand", "write note sign"],
    ["💅", "nail polish", "sassy fab"],
    ["🤦", "facepalm", "smh oops"],
    ["🤷", "shrug", "idk dunno whatever"],
    ["🙋", "raising hand person", "me volunteer question"],
    ["🙇", "bowing", "sorry respect thanks"],
    ["🧠", "brain", "smart think idea big brain"],
  ],
  celebrations: [
    ["🩷", "pink heart", "love like heart"],
    ["❤️", "red heart", "love like heart"],
    ["🧡", "orange heart", "love heart"],
    ["💛", "yellow heart", "love heart"],
    ["💚", "green heart", "love heart"],
    ["🩵", "light blue heart", "love heart"],
    ["💙", "blue heart", "love heart"],
    ["💜", "purple heart", "love heart"],
    ["🖤", "black heart", "love heart"],
    ["🤍", "white heart", "love heart"],
    ["💔", "broken heart", "sad heartbreak"],
    ["❤️‍🔥", "heart on fire", "love passion fire"],
    ["💕", "two hearts", "love"],
    ["💖", "sparkling heart", "love sparkle"],
    ["💗", "growing heart", "love"],
    ["💓", "beating heart", "love"],
    ["💘", "heart with arrow", "love cupid"],
    ["🎉", "party popper", "party celebrate tada congrats"],
    ["🎊", "confetti ball", "party celebrate"],
    ["🎈", "balloon", "party birthday"],
    ["🎁", "gift", "present birthday"],
    ["🎂", "birthday cake", "party celebrate"],
    ["🥂", "clinking glasses", "cheers toast celebrate"],
    ["🍾", "champagne", "celebrate pop toast"],
    ["🎆", "fireworks", "celebrate boom"],
    ["🎇", "sparkler", "celebrate"],
    ["✨", "sparkles", "magic shiny new clean star"],
    ["🌟", "glowing star", "star shine"],
    ["⭐", "star", "favorite rate"],
    ["💫", "dizzy star", "magic"],
    ["🏆", "trophy", "win winner prize champion"],
    ["🥇", "first place medal", "gold win 1st"],
    ["🥈", "second place medal", "silver 2nd"],
    ["🥉", "third place medal", "bronze 3rd"],
    ["🏅", "sports medal", "win award"],
    ["👑", "crown", "king queen boss royal"],
    ["🔥", "fire", "hot lit flame awesome"],
    ["💥", "boom", "explosion collision bang"],
    ["💯", "hundred", "100 perfect score keep it real"],
  ],
  objects: [
    ["🚀", "rocket", "launch ship fast deploy space"],
    ["🚢", "ship", "deploy boat launch"],
    ["✈️", "airplane", "flight travel"],
    ["🏎️", "racing car", "fast speed"],
    ["🐛", "bug", "insect issue error debug"],
    ["🪲", "beetle", "bug"],
    ["🐞", "ladybug", "bug"],
    ["🐝", "bee", "busy buzz"],
    ["🦋", "butterfly", "pretty"],
    ["🐢", "turtle", "slow steady"],
    ["🐳", "whale", "docker ocean"],
    ["🐙", "octopus", "github"],
    ["🦄", "unicorn", "magic rare"],
    ["🐶", "dog", "puppy pet"],
    ["🐱", "cat", "kitty pet"],
    ["🦊", "fox", "clever"],
    ["🦉", "owl", "wise night"],
    ["💡", "light bulb", "idea tip bright"],
    ["🔧", "wrench", "fix tool config"],
    ["🔨", "hammer", "build tool"],
    ["🛠️", "hammer and wrench", "build fix tools"],
    ["⚙️", "gear", "settings config"],
    ["🧰", "toolbox", "tools fix"],
    ["🧪", "test tube", "experiment test lab"],
    ["🔬", "microscope", "inspect research debug"],
    ["💻", "laptop", "code computer dev"],
    ["🖥️", "desktop computer", "screen dev"],
    ["📱", "mobile phone", "phone ios"],
    ["⌨️", "keyboard", "type code"],
    ["🔒", "locked", "security private lock"],
    ["🔓", "unlocked", "open"],
    ["🔑", "key", "secret auth access"],
    ["🛡️", "shield", "security protect"],
    ["📌", "pushpin", "pin important"],
    ["📎", "paperclip", "attach"],
    ["🔖", "bookmark", "save"],
    ["🔗", "link", "url chain"],
    ["📝", "memo", "note write doc"],
    ["📄", "page", "doc file"],
    ["📁", "folder", "files"],
    ["📊", "bar chart", "metrics data stats"],
    ["📈", "chart increasing", "growth up stonks"],
    ["📉", "chart decreasing", "down drop"],
    ["📅", "calendar", "date schedule"],
    ["⏰", "alarm clock", "time reminder"],
    ["⏳", "hourglass", "wait loading time"],
    ["🔔", "bell", "notify alert"],
    ["📣", "megaphone", "announce shout"],
    ["🔍", "magnifying glass", "search find"],
    ["🎯", "bullseye", "target goal exact"],
    ["🧭", "compass", "direction navigate"],
    ["📦", "package", "box ship release"],
    ["🧹", "broom", "clean sweep"],
    ["🗑️", "wastebasket", "trash delete"],
    ["☕", "coffee", "caffeine morning"],
    ["🍵", "tea", "drink"],
    ["🍺", "beer", "cheers drink"],
    ["🍕", "pizza", "food"],
    ["🌮", "taco", "food"],
    ["🍩", "donut", "sweet food"],
    ["💎", "gem", "diamond precious"],
    ["💰", "money bag", "cash rich"],
    ["🌱", "seedling", "grow new plant"],
    ["🌈", "rainbow", "color pride"],
    ["☀️", "sun", "bright day"],
    ["🌙", "crescent moon", "night"],
    ["❄️", "snowflake", "cold freeze"],
    ["⚡", "high voltage", "lightning zap fast power"],
  ],
  symbols: [
    ["✅", "check mark button", "check done yes ok pass complete"],
    ["☑️", "check box", "check done"],
    ["✔️", "check mark", "check yes"],
    ["❌", "cross mark", "no wrong fail error x"],
    ["❎", "cross mark button", "no x"],
    ["‼️", "double exclamation", "bangbang urgent important alert"],
    ["❗", "exclamation", "important alert bang"],
    ["❓", "question", "what why help"],
    ["⁉️", "exclamation question", "interrobang what"],
    ["⚠️", "warning", "caution alert danger"],
    ["🚨", "rotating light", "siren alert emergency"],
    ["🛑", "stop sign", "stop halt"],
    ["🚫", "prohibited", "no ban block"],
    ["➕", "plus", "add more"],
    ["➖", "minus", "remove less"],
    ["♻️", "recycling", "reuse refactor"],
    ["🔄", "counterclockwise arrows", "refresh sync reload"],
    ["🔀", "shuffle", "random mix"],
    ["⬆️", "up arrow", "up bump"],
    ["⬇️", "down arrow", "down"],
    ["➡️", "right arrow", "next arrow"],
    ["⬅️", "left arrow", "back arrow"],
    ["ℹ️", "information", "info details"],
    ["🆕", "new", "fresh"],
    ["🆙", "up", "bump"],
    ["🆗", "ok", "yes fine"],
    ["🆘", "sos", "help urgent"],
    ["💤", "zzz", "sleep tired"],
    ["💬", "speech balloon", "comment chat"],
    ["💭", "thought balloon", "think idea"],
    ["🚩", "triangular flag", "red flag warning"],
    ["🏁", "chequered flag", "finish done race"],
    ["🟢", "green circle", "ok go online"],
    ["🟡", "yellow circle", "warn pending"],
    ["🔴", "red circle", "error stop live"],
    ["🔵", "blue circle", "info"],
    ["🟣", "purple circle", "purple"],
    ["⚪", "white circle", "white"],
    ["⚫", "black circle", "black"],
  ],
};

export const EMOJI_CATALOG: readonly EmojiEntry[] = EMOJI_CATEGORIES.flatMap(
  ({ id }) =>
    RAW_BY_CATEGORY[id].map(([emoji, name, keywords]) => ({
      emoji,
      name,
      keywords: keywords.split(" ").filter(Boolean),
      category: id,
    })),
);

const BY_CATEGORY_MAP: Readonly<Record<EmojiCategoryId, readonly EmojiEntry[]>> = {
  smileys: EMOJI_CATALOG.filter((e) => e.category === "smileys"),
  hands: EMOJI_CATALOG.filter((e) => e.category === "hands"),
  celebrations: EMOJI_CATALOG.filter((e) => e.category === "celebrations"),
  objects: EMOJI_CATALOG.filter((e) => e.category === "objects"),
  symbols: EMOJI_CATALOG.filter((e) => e.category === "symbols"),
};

export function emojisForCategory(category: EmojiCategoryId): readonly EmojiEntry[] {
  return BY_CATEGORY_MAP[category];
}

/** Rank and filter the emoji catalog by space-separated search terms. */
export function searchEmojis(rawQuery: string): readonly EmojiEntry[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return EMOJI_CATALOG;
  const tokens = query.split(/\s+/).filter(Boolean);

  const scored: Array<{ entry: EmojiEntry; score: number }> = [];
  for (const entry of EMOJI_CATALOG) {
    if (entry.emoji === rawQuery.trim()) {
      scored.push({ entry, score: 0 });
      continue;
    }
    let best = 0;
    let matchedAll = true;
    for (const token of tokens) {
      if (entry.name === token) {
        best = Math.max(best, 1);
      } else if (entry.keywords.includes(token)) {
        best = Math.max(best, 2);
      } else if (entry.name.startsWith(token)) {
        best = Math.max(best, 3);
      } else if (entry.keywords.some((kw) => kw.startsWith(token))) {
        best = Math.max(best, 4);
      } else if (
        entry.name.includes(token) ||
        entry.keywords.some((kw) => kw.includes(token))
      ) {
        best = Math.max(best, 5);
      } else {
        matchedAll = false;
        break;
      }
    }
    if (matchedAll) {
      scored.push({ entry, score: best });
    }
  }

  scored.sort((a, b) => a.score - b.score);
  return scored.map((item) => item.entry);
}

const RAW_EMOJI_RE =
  /^(?:\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}]|[0-9#*]\uFE0F?\u20E3)(?:\uFE0F|\u200D|\p{Emoji_Modifier}|\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}]|\u20E3)*$/u;

/** True when the trimmed string looks like a single raw Unicode emoji sequence. */
export function isLikelyRawEmoji(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 32 || /\s/.test(trimmed)) return false;
  return RAW_EMOJI_RE.test(trimmed);
}

export const RECENT_EMOJIS_STORAGE_KEY = "bb-studio.reactions.recent-emojis.v1";
const MAX_STORED_RECENTS = 12;
const MAX_QUICK_ROW_EMOJIS = 8;

/** Read recently used reaction emojis from localStorage (newest first). */
export function readRecentEmojis(): string[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(RECENT_EMOJIS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      result.push(trimmed);
      if (result.length >= MAX_STORED_RECENTS) break;
    }
    return result;
  } catch {
    return [];
  }
}

/** Record an emoji as most recently used in localStorage and return the updated list. */
export function recordRecentEmoji(rawEmoji: string): string[] {
  const emoji = rawEmoji.trim();
  if (!emoji) return readRecentEmojis();
  const next = [emoji, ...readRecentEmojis().filter((item) => item !== emoji)].slice(
    0,
    MAX_STORED_RECENTS,
  );
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(RECENT_EMOJIS_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // Storage may be unavailable in private/sandboxed contexts.
  }
  return next;
}

/** Combine the default quick-react emojis with recent emojis, deduplicated and capped to 1 row. */
export function buildQuickReactionEmojis(
  defaults: readonly string[],
  recents: readonly string[],
): string[] {
  const seen = new Set<string>();
  const row: string[] = [];
  for (const emoji of defaults) {
    if (seen.has(emoji)) continue;
    seen.add(emoji);
    row.push(emoji);
  }
  for (const emoji of recents) {
    if (row.length >= MAX_QUICK_ROW_EMOJIS) break;
    if (seen.has(emoji)) continue;
    seen.add(emoji);
    row.push(emoji);
  }
  return row;
}
